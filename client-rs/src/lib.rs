//! Glade rust wire client (GLP-0006 P0.S3) — a supplier-side mirror of the TS
//! session client (`glade/client-ts`). It wraps the frozen wire (`glade-wire`)
//! and the proven node choreography (subscribe / ops / exchange; the R4 provider
//! protocol) behind a small async API a rust SUPPLIER attaches through, with no
//! node internals (P00-a: suppliers depend on the wire + a client lib only).
//!
//! - [`client::GladeClient`] — the connection + session: connect / hello /
//!   subscribe / append / send_ops / exchange, the provider loop
//!   (`on_exchange_req` + `respond_exchange`), fan-out `on_ops`, and reattach
//!   (`on_drop` + `reconnect`). `append_outcome` / `send_ops_outcome` return
//!   the node's answer to each op; `on_refused` reports every refusal, and
//!   `on_unplaced` every op the node could not place. `subscribe_outcome`
//!   returns a subscribe's heads, or its refusal and reason; `on_zone_refused`
//!   reports a zone refused after its ack, which `live` then no longer counts.
//!   `open_channel`, `send_channel_data`, and `close_channel` send transient
//!   frames, and `on_channel` receives them in connection order.
//! - [`answers::Answers`] — the sent ops, kept by hash until the node's status
//!   names them (GladeSubstrateV1 §6, R1 and R7; W5's ops not placed), and
//!   [`answers::Subscribes`], the subscribes waiting for their ack or replay.
//! - [`supplier::Supplier`] — the thin authority helper (serve_exchange /
//!   serve_share / reattach-on-drop) mirroring the glial kit.
//! - [`session::Session`] — per-origin chain store + lww/log folds, the rust
//!   twin of the node's store + the taut fold oracle.
//!
//! Conforms byte-for-byte to the wire codec + op-hash oracle (`glade-wire`).

pub mod answers;
pub mod client;
pub mod hash;
mod inbound;
pub mod session;
pub mod supplier;
pub mod ws;

pub use answers::{OpOutcome, OpStatus, SubscribeOutcome, ZoneRefusal};
pub use client::{ExchangeOutcome, GladeClient};
pub use inbound::ChannelEvent;
pub use supplier::{Backoff, ShareController, Supplier, SupplierConfig, SupplierSurface};
