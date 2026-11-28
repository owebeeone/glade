use std::fmt;
use std::fs::File;
use std::io::{self, Read};
use std::path::PathBuf;

use crate::appdecl::AppDecl;
use crate::claims::Leases;
use crate::netconf::{Network, Relays};
use crate::registry::HOME;
use crate::sysdir::Profile;

// ---- configuration --------------------------------------------------------

/// What `glade-node`'s command line says: its flags, then the positional port
/// and app-data store directory. And the instance root, which the composition
/// root reads from its environment.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Settings {
    pub profile: Option<Profile>,
    pub name: Option<String>,
    pub operator: Option<String>,
    pub apps: Vec<String>,
    pub peers: Vec<String>,
    /// `--enforce-client-grants` (plan Step 4.3): check client sessions
    /// against the grant fold too. Off by default.
    pub enforce_client_grants: bool,
    pub positional: Vec<String>,
    /// Where the booted form's instance lives, `<root>/sys/<name>`:
    /// `GLADE_HOME`, else `$HOME/.glade` (`sysdir::instance_root`), read once
    /// by the composition root. `None`, as a test's settings leave it, boots
    /// nothing: `NodeStart::from_settings` refuses a booted start without it.
    pub instance_root: Option<PathBuf>,
    /// `--recovery-out PATH` (plan Step 4.1c): where a first boot writes the
    /// secret of the recovery key it commits.
    pub recovery_out: Option<String>,
    /// The running program's path, which the recovery warning names (plan
    /// Step 4.1c), read once by the composition root, as the instance root
    /// is. `None` names `glade-node`.
    pub program: Option<PathBuf>,
    /// How long the node's claims live and how often it renews them (F1):
    /// by default five minutes, renewed every 100 s; a booted start's root
    /// sets them from `lease_ms` when it is given.
    pub leases: Leases,
    /// `--lease-ms <n>` (plan Step 4.6), which the entry point takes out of
    /// the arguments before either root reads them. A booted start takes its
    /// leases from it, or is refused, and prints them after `node`. The
    /// legacy form ignores it, as it ignores `--config` and `--peer`.
    pub lease_ms: Option<String>,
    /// `--config PATH` (plan Step 4.5): the node's network file, which must
    /// be an absolute path. The legacy form ignores it, as it ignores
    /// `--peer`.
    pub config: Option<String>,
    /// Explicit disposable IC3 qualification provisioning. Absent retains the
    /// legacy store path; this does not activate an existing resource or store.
    pub independent_config: Option<String>,
    pub local_channel: LocalChannelOptions,
    /// The node's network: the `--config` file's, then the `--peer` flags'
    /// (`netconf::load`), which the composition root loads before it builds
    /// `NodeStart`. With no file, `127.0.0.1:0` alone, relays off.
    pub network: Network,
}

impl Settings {
    /// Parse the arguments after the program name exactly as the hand-written
    /// root does: an unknown `--profile` is no profile, a flag given no value
    /// reads as absent, and anything that is not a flag is positional. Explicit
    /// independent qualification is stricter: missing/repeated paths remain
    /// present and malformed so NodeStart refuses rather than choosing legacy. The
    /// instance root, the program's path and the leases are not arguments,
    /// `--lease-ms` is taken out before this reads them, and the network is
    /// loaded from the file and the flags: the composition root sets them.
    pub fn from_args(args: impl IntoIterator<Item = String>) -> Settings {
        let mut settings = Settings::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--profile" => settings.profile = args.next().and_then(|s| Profile::parse(&s)),
                "--name" => settings.name = args.next(),
                "--operator" => settings.operator = args.next(),
                "--app" => settings.apps.extend(args.next()),
                "--recovery-out" => settings.recovery_out = args.next(),
                "--peer" => settings.peers.extend(args.next()),
                "--config" => settings.config = args.next(),
                "--local-channel" => settings
                    .local_channel
                    .routes
                    .push(args.next().unwrap_or_default()),
                "--local-channel-provider-key-file" => {
                    settings
                        .local_channel
                        .key_files
                        .push(args.next().unwrap_or_default());
                }
                "--independent-config" => {
                    let value = args.next().unwrap_or_default();
                    settings.independent_config = Some(if settings.independent_config.is_some() {
                        String::new()
                    } else {
                        value
                    });
                }
                "--enforce-client-grants" => settings.enforce_client_grants = true,
                _ => settings.positional.push(arg),
            }
        }
        settings
    }

    /// Whether this start boots an instance: `--profile` or `--name` given.
    pub fn booted(&self) -> bool {
        self.profile.is_some() || self.name.is_some()
    }

    /// The port to listen on: the first positional, else 0 (the OS chooses).
    pub fn port(&self) -> u16 {
        self.positional
            .first()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    }

    /// The app-data store directory, when the second positional names one.
    pub fn store_dir(&self) -> Option<&str> {
        self.positional.get(1).map(String::as_str)
    }

    /// Validate the route and load its provider key before opening the store.
    pub fn prepare_local_channel(&mut self, decls: &[AppDecl]) -> io::Result<()> {
        self.local_channel.mount = self.read_local_channel(decls)?;
        Ok(())
    }

    pub fn local_channel_mount(&self) -> Option<(&str, &str, [u8; 32])> {
        self.local_channel.mount.as_ref().map(|mount| {
            (
                mount.share.as_str(),
                mount.surface.as_str(),
                mount.provider_key,
            )
        })
    }

    fn read_local_channel(&self, decls: &[AppDecl]) -> io::Result<Option<LocalChannelMount>> {
        let Some((share, surface)) = self.local_channel.route()? else {
            if !self.local_channel.key_files.is_empty() {
                return Err(invalid_channel(
                    "is required with --local-channel-provider-key-file",
                ));
            }
            return Ok(None);
        };
        if !self.booted()
            || self.profile.unwrap_or(Profile::Local) != Profile::Local
            || self.independent_config.is_some()
        {
            return Err(invalid_channel("requires the booted local profile"));
        }
        if !self.peers.is_empty()
            || !self.network.peers.is_empty()
            || self.network.relays != Relays::Off
            || self
                .network
                .bind
                .iter()
                .any(|address| !address.ip().is_loopback())
        {
            return Err(invalid_channel(
                "requires loopback networking without peers or relays",
            ));
        }
        let declared = decls
            .iter()
            .flat_map(|decl| &decl.workspaces)
            .any(|workspace| workspace.share == share);
        if share == HOME || !declared {
            return Err(invalid_channel(
                "requires a declared workspace from a loaded app",
            ));
        }
        let [path] = self.local_channel.key_files.as_slice() else {
            return Err(invalid_channel(
                "requires exactly one --local-channel-provider-key-file",
            ));
        };
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|file| file.take(33).read_to_end(&mut bytes))
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    "--local-channel provider key file could not be read",
                )
            })?;
        let provider_key = bytes
            .try_into()
            .map_err(|_| invalid_channel("provider key file must contain exactly 32 bytes"))?;
        Ok(Some(LocalChannelMount {
            share: share.to_owned(),
            surface: surface.to_owned(),
            provider_key,
        }))
    }
}

/// Startup-only options for one transient local channel.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LocalChannelOptions {
    routes: Vec<String>,
    key_files: Vec<String>,
    mount: Option<LocalChannelMount>,
}

impl LocalChannelOptions {
    fn route(&self) -> io::Result<Option<(&str, &str)>> {
        match self.routes.as_slice() {
            [] => Ok(None),
            [route] => match route.split_once('/') {
                Some((share, surface))
                    if valid_channel_part(share) && valid_channel_part(surface) =>
                {
                    Ok(Some((share, surface)))
                }
                _ => Err(invalid_channel("requires SHARE/SURFACE")),
            },
            _ => Err(invalid_channel("allows only one mount")),
        }
    }
}

#[derive(Clone, PartialEq)]
struct LocalChannelMount {
    share: String,
    surface: String,
    provider_key: [u8; 32],
}

impl fmt::Debug for LocalChannelMount {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LocalChannelMount")
            .field("share", &self.share)
            .field("surface", &self.surface)
            .finish_non_exhaustive()
    }
}

fn valid_channel_part(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 128
        && part
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

fn invalid_channel(reason: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("--local-channel {reason}"),
    )
}

/// The configuration binding's port. Node-local (plan Step 4.5, the owner's
/// ruling of 2026-09-27): its consumers are all in glade-node.
pub trait ConfigPort: Send + Sync {
    fn settings(&self) -> &Settings;

    /// The node's network: where its endpoint binds, its relays and its
    /// peers.
    fn network(&self) -> &Network {
        &self.settings().network
    }
}
