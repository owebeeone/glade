//! Local, transient channels between one caller and one attached supplier.

use std::collections::BTreeMap;
use std::io;
use std::sync::Arc;

use ed25519_dalek::SigningKey;
use glade_wire::generated::{
    ChannelClose, ChannelData, ChannelOpen, ErrorCode, Heads, StreamHeads, Subscribe,
};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, Notify};

use crate::frame::Frame;
use crate::router::SessionId;
use crate::session::refused_subscribe;

pub(crate) const QUEUE_DEPTH: usize = 8;
const MAX_CHANNELS: usize = 64;
const MAX_DATA: usize = (2 << 20) + 1024;
const MAX_ALIAS: usize = 128;
const MAX_REASON: usize = 256;

pub(crate) struct Mount {
    share: String,
    surface: String,
    provider_digest: SigningKey,
    alias_prefix: String,
}

impl Mount {
    pub(crate) fn new(share: String, surface: String, provider_key: [u8; 32]) -> io::Result<Self> {
        if share.is_empty() || surface.is_empty() || share == crate::registry::HOME {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid local channel route",
            ));
        }
        let nonce = crate::signing::random_seed()?;
        let alias_prefix = crate::mesh::hex_id(&nonce);
        Ok(Self {
            share,
            surface,
            provider_digest: SigningKey::from_bytes(&Sha256::digest(provider_key).into()),
            alias_prefix,
        })
    }

    pub(crate) fn matches(&self, share: &str, surface: &str) -> bool {
        self.share == share && self.surface == surface
    }

    fn permits(&self, key: &[u8]) -> bool {
        // SigningKey equality uses the crate's constant-time comparison of its
        // fixed-size secret bytes. This verification runs only on attachment.
        key.len() == 32
            && self.provider_digest == SigningKey::from_bytes(&Sha256::digest(key).into())
    }
}

struct Session {
    out: mpsc::Sender<Frame>,
    stop: Arc<Notify>,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct End {
    session: SessionId,
    alias: String,
}

impl End {
    fn new(session: SessionId, alias: String) -> Self {
        Self { session, alias }
    }

    fn close(&self, reason: Option<String>) -> Frame {
        Frame::ChannelClose(ChannelClose {
            channel: self.alias.clone(),
            reason,
        })
    }
}

#[derive(Clone, Copy)]
struct Provider {
    session: SessionId,
    epoch: u64,
}

struct Partner {
    end: End,
    epoch: u64,
}

#[derive(Default)]
pub(crate) struct LocalChannels {
    sessions: BTreeMap<SessionId, Session>,
    routes: BTreeMap<End, Partner>,
    provider: Option<Provider>,
    epoch: u64,
    next_alias: u64,
}

impl LocalChannels {
    pub(crate) fn register(&mut self, sid: SessionId, out: mpsc::Sender<Frame>, stop: Arc<Notify>) {
        self.sessions.insert(sid, Session { out, stop });
    }

    pub(crate) fn attach(&mut self, mount: &Mount, sid: SessionId, request: Subscribe) {
        let key = request.key.unwrap_or_default();
        let refusal = if !mount.permits(&key) || request.from.is_some() {
            Some("invalid local channel provider capability")
        } else if self.provider.is_some() {
            Some("a local channel provider is already attached")
        } else {
            None
        };
        if let Some(reason) = refusal {
            for frame in refused_subscribe(
                ErrorCode::Unauthorized,
                reason.into(),
                &request.share,
                &request.glade_id,
            ) {
                if !self.send(sid, frame) {
                    break;
                }
            }
            return;
        }
        let ack = Frame::Heads(Heads {
            streams: vec![StreamHeads {
                share: request.share,
                glade_id: request.glade_id,
                key,
                heads: vec![],
            }],
        });
        if self.send(sid, ack) {
            self.epoch += 1;
            self.provider = Some(Provider {
                session: sid,
                epoch: self.epoch,
            });
        }
    }

    pub(crate) fn open(
        &mut self,
        mount: &Mount,
        sid: SessionId,
        frame: ChannelOpen,
        alias_was_echo: bool,
    ) {
        let caller = End::new(sid, frame.channel);
        if self.routes.contains_key(&caller) {
            self.close_both(&caller, "channel alias already in use");
            return;
        }
        let refusal = if alias_was_echo {
            Some("channel alias already in use")
        } else if caller.alias.is_empty()
            || caller.alias.len() > MAX_ALIAS
            || frame.key.is_some_and(|key| !key.is_empty())
        {
            Some("invalid local channel open")
        } else if self.provider.is_none() {
            Some("no local channel provider attached")
        } else if self
            .provider
            .is_some_and(|provider| provider.session == sid)
        {
            Some("a local channel must join two sessions")
        } else if self.routes.len() >= 2 * MAX_CHANNELS {
            Some("local channel capacity reached")
        } else {
            None
        };
        if let Some(reason) = refusal {
            if caller.alias.len() <= MAX_ALIAS {
                self.send(sid, caller.close(Some(reason.into())));
            }
            return;
        }

        let provider = self.provider.expect("local supplier was checked");
        self.next_alias += 1;
        let channel = format!(
            "{}-{}-{}",
            mount.alias_prefix, provider.epoch, self.next_alias
        );
        let supplier = End::new(provider.session, channel.clone());
        let open = Frame::ChannelOpen(ChannelOpen {
            share: frame.share,
            glade_id: frame.glade_id,
            channel,
            key: None,
        });
        if self.send(provider.session, open) {
            self.routes.insert(
                caller.clone(),
                Partner {
                    end: supplier.clone(),
                    epoch: provider.epoch,
                },
            );
            self.routes.insert(
                supplier,
                Partner {
                    end: caller,
                    epoch: provider.epoch,
                },
            );
        } else {
            self.send(
                sid,
                caller.close(Some("local channel provider unavailable".into())),
            );
        }
    }

    pub(crate) fn data(&mut self, sid: SessionId, mut frame: ChannelData) -> bool {
        let sender = End::new(sid, std::mem::take(&mut frame.channel));
        let Some(partner) = self.routes.get(&sender) else {
            return false;
        };
        if frame.data.len() > MAX_DATA {
            self.close_both(&sender, "local channel frame exceeds the size limit");
        } else if self
            .provider
            .is_some_and(|provider| provider.epoch == partner.epoch)
        {
            frame.channel.clone_from(&partner.end.alias);
            if !self.send(partner.end.session, Frame::ChannelData(frame)) {
                self.close_both(&sender, "local channel peer unavailable or slow");
            }
        }
        true
    }

    pub(crate) fn close(&mut self, sid: SessionId, alias: String, reason: Option<String>) -> bool {
        let Some(peer) = self.remove(&End::new(sid, alias)) else {
            return false;
        };
        self.send(
            peer.session,
            peer.close(reason.filter(|reason| reason.len() <= MAX_REASON)),
        );
        true
    }

    pub(crate) fn contains(&self, sid: SessionId, alias: &str) -> bool {
        alias.len() <= MAX_ALIAS && self.routes.contains_key(&End::new(sid, alias.into()))
    }

    pub(crate) fn ended(&mut self, sid: SessionId) {
        self.sessions.remove(&sid);
        if self
            .provider
            .is_some_and(|provider| provider.session == sid)
        {
            self.provider = None;
        }
        let aliases: Vec<_> = self
            .routes
            .keys()
            .filter(|end| end.session == sid)
            .map(|end| end.alias.clone())
            .collect();
        for alias in aliases {
            self.close(sid, alias, Some("local channel peer disconnected".into()));
        }
    }

    fn remove(&mut self, sender: &End) -> Option<End> {
        let peer = self.routes.remove(sender)?.end;
        self.routes.remove(&peer);
        Some(peer)
    }

    fn close_both(&mut self, sender: &End, reason: &str) {
        if let Some(peer) = self.remove(sender) {
            self.send(peer.session, peer.close(Some(reason.into())));
            self.send(sender.session, sender.close(Some(reason.into())));
        }
    }

    fn send(&self, sid: SessionId, frame: Frame) -> bool {
        let Some(session) = self.sessions.get(&sid) else {
            return false;
        };
        if session.out.try_send(frame).is_ok() {
            return true;
        }
        session.stop.notify_one();
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_slow_provider_is_closed_and_its_epoch_cannot_route_again() {
        let key = [5; 32];
        let mount = Mount::new("share".into(), "surface".into(), key).unwrap();
        let mut channels = LocalChannels::default();
        let (caller, mut caller_frames) = mpsc::channel(QUEUE_DEPTH);
        channels.register(1, caller, Arc::new(Notify::new()));
        let (provider, mut provider_frames) = mpsc::channel(QUEUE_DEPTH);
        let stop = Arc::new(Notify::new());
        channels.register(2, provider, stop.clone());
        let subscription = Subscribe {
            share: "share".into(),
            glade_id: "surface".into(),
            key: Some(key.to_vec()),
            from: None,
        };
        let open = ChannelOpen {
            share: "share".into(),
            glade_id: "surface".into(),
            channel: "alias".into(),
            key: None,
        };
        channels.attach(&mount, 2, subscription.clone());
        assert!(matches!(provider_frames.try_recv(), Ok(Frame::Heads(_))));
        channels.open(&mount, 1, open.clone(), false);
        let Ok(Frame::ChannelOpen(old)) = provider_frames.try_recv() else {
            panic!("first provider must receive the open");
        };
        let payload = ChannelData {
            channel: open.channel.clone(),
            data: vec![0],
        };
        for _ in 0..=QUEUE_DEPTH {
            assert!(channels.data(1, payload.clone()));
        }
        assert_eq!(provider_frames.len(), QUEUE_DEPTH);
        assert!(matches!(
            caller_frames.try_recv(),
            Ok(Frame::ChannelClose(close)) if close.channel == "alias"
        ));
        tokio::time::timeout(std::time::Duration::from_secs(1), stop.notified())
            .await
            .expect("the bounded writer must disconnect");
        assert!(!channels.data(1, payload));

        channels.ended(2);
        let (replacement, mut replacement_frames) = mpsc::channel(QUEUE_DEPTH);
        channels.register(3, replacement, Arc::new(Notify::new()));
        channels.attach(&mount, 3, subscription);
        assert!(matches!(replacement_frames.try_recv(), Ok(Frame::Heads(_))));
        channels.open(&mount, 1, open, false);
        let Ok(Frame::ChannelOpen(new)) = replacement_frames.try_recv() else {
            panic!("replacement must receive the open");
        };
        assert_ne!(old.channel, new.channel);
        assert!(!channels.close(3, old.channel, None));
    }
}
