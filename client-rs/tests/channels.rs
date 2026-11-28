//! Exercise the public channel client against a controlled binary wire peer.

use std::io;
use std::time::Duration;

use glade_client::{ChannelEvent, GladeClient};
use glade_wire::cbor::{self, Cbor};
use glade_wire::generated::{ChannelClose, ChannelData, ChannelOpen, FrameType};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

const DEADLINE: Duration = Duration::from_secs(5);

async fn connected_peer(client: &GladeClient) -> TcpStream {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = listener.local_addr().unwrap().to_string();
    let peer = async {
        let (mut peer, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(peer.read_u8().await.unwrap());
        }
        peer.write_all(b"HTTP/1.1 101 Switching Protocols\r\n\r\n")
            .await
            .unwrap();
        peer
    };
    let (connected, peer) = timeout(DEADLINE, async {
        tokio::join!(client.connect(&endpoint), peer)
    })
    .await
    .unwrap();
    connected.unwrap();
    peer
}

fn frame(ty: FrameType, body: Cbor) -> Vec<u8> {
    let mut frame = vec![ty.wire() as u8];
    frame.extend(cbor::encode(&body));
    frame
}

async fn send_wire(peer: &mut TcpStream, frame: &[u8]) {
    assert!(frame.len() < 126);
    peer.write_all(&[0x82, frame.len() as u8]).await.unwrap();
    peer.write_all(frame).await.unwrap();
}

async fn take_wire(peer: &mut TcpStream) -> Vec<u8> {
    let mut header = [0; 2];
    peer.read_exact(&mut header).await.unwrap();
    assert_eq!(header[0], 0x82);
    assert!(header[1] >= 0x80 && header[1] < 0x80 + 126);
    let mut mask = [0; 4];
    peer.read_exact(&mut mask).await.unwrap();
    let mut frame = vec![0; usize::from(header[1] & 0x7f)];
    peer.read_exact(&mut frame).await.unwrap();
    for (index, byte) in frame.iter_mut().enumerate() {
        *byte ^= mask[index % mask.len()];
    }
    frame
}

#[tokio::test]
async fn channel_open_data_and_close_keep_wire_identity_and_arrival_order() {
    let client = GladeClient::new("test-channel");
    let mut peer = connected_peer(&client).await;
    let mut events = client.on_channel().await.unwrap();
    let open = ChannelOpen {
        share: "workspace".into(),
        glade_id: "example".into(),
        channel: "channel-1".into(),
        key: Some(vec![7, 8]),
    };
    let first = ChannelData {
        channel: open.channel.clone(),
        data: vec![0, 255],
    };
    let second = ChannelData {
        channel: open.channel.clone(),
        data: vec![41],
    };
    let close = ChannelClose {
        channel: open.channel.clone(),
        reason: Some("done".into()),
    };
    client.open_channel(open.clone()).await.unwrap();
    client.send_channel_data(first.clone()).await.unwrap();
    client.send_channel_data(second.clone()).await.unwrap();
    client.close_channel(close.clone()).await.unwrap();

    for (expected, event) in [
        (
            frame(FrameType::ChannelOpen, open.to_cbor()),
            ChannelEvent::Open(open),
        ),
        (
            frame(FrameType::ChannelData, first.to_cbor()),
            ChannelEvent::Data(first),
        ),
        (
            frame(FrameType::ChannelData, second.to_cbor()),
            ChannelEvent::Data(second),
        ),
        (
            frame(FrameType::ChannelClose, close.to_cbor()),
            ChannelEvent::Close(close),
        ),
    ] {
        assert_eq!(
            timeout(DEADLINE, take_wire(&mut peer)).await.unwrap(),
            expected
        );
        send_wire(&mut peer, &expected).await;
        assert_eq!(timeout(DEADLINE, events.recv()).await.unwrap(), Some(event));
    }
    // Losing the carrier ends transient delivery.
    drop(peer);
    assert_eq!(timeout(DEADLINE, events.recv()).await.unwrap(), None);
}

#[tokio::test]
async fn channel_receiver_belongs_to_one_connection_and_has_one_owner() {
    let client = GladeClient::new("test-channel");
    assert!(matches!(
        client.on_channel().await,
        Err(error) if error.kind() == io::ErrorKind::NotConnected
    ));
    let _first = connected_peer(&client).await;
    let mut first_events = client.on_channel().await.unwrap();
    assert!(matches!(
        client.on_channel().await,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists
    ));

    let mut second = connected_peer(&client).await;
    assert_eq!(timeout(DEADLINE, first_events.recv()).await.unwrap(), None);
    let mut second_events = client.on_channel().await.unwrap();
    let data = ChannelData {
        channel: "new".into(),
        data: vec![42],
    };
    send_wire(&mut second, &frame(FrameType::ChannelData, data.to_cbor())).await;
    assert_eq!(
        timeout(DEADLINE, second_events.recv()).await.unwrap(),
        Some(ChannelEvent::Data(data))
    );

    client.close().await;
    assert_eq!(timeout(DEADLINE, second_events.recv()).await.unwrap(), None);
}

#[tokio::test]
async fn full_channel_queue_ends_the_connection_without_skipping_events() {
    let client = GladeClient::new("test-channel");
    let mut peer = connected_peer(&client).await;
    let mut events = client.on_channel().await.unwrap();
    let mut dropped = client.on_drop().await;
    for value in 0..32 {
        let data = ChannelData {
            channel: "overload".into(),
            data: vec![value],
        };
        send_wire(&mut peer, &frame(FrameType::ChannelData, data.to_cbor())).await;
    }
    assert_eq!(timeout(DEADLINE, dropped.recv()).await.unwrap(), Some(()));
    let mut read = 0u8;
    while let Some(event) = timeout(DEADLINE, events.recv()).await.unwrap() {
        assert_eq!(
            event,
            ChannelEvent::Data(ChannelData {
                channel: "overload".into(),
                data: vec![read],
            })
        );
        read += 1;
    }
    assert!(read > 0 && read < 32);
    assert!(matches!(
        client.close_channel(ChannelClose { channel: "overload".into(), reason: None }).await,
        Err(error) if error.kind() == io::ErrorKind::NotConnected
    ));
}
