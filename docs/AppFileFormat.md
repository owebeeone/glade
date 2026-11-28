# The `<app>.glade` file format

An `<app>.glade` file declares what an application puts on glade: the surfaces
it shares, the services it answers, the access it grants and withdraws, and the
workspace share it serves from. A glade node loads the file when it starts and
registers each declaration as an ordinary record. The file is data: nothing in
it runs.

This page is about the line-oriented `glade-app` app-declaration file, the
`.glade` file a glade node loads; the brace-nested `.glade` files under
`dev-docs/examples/` in the glade-wz workspace are a different declaration
language, a design sketch that nothing implements.

The page describes the format as today's node accepts it.

## Words used here

- **share**: a replicated space, named by a token such as `ws-razel`.
- **surface**: one typed thing shared on a share, named by its **glade id**,
  such as `term.log`.
- **principal**: who holds a grant, such as `owner`.
- **verb**: what a grant allows on a share, such as `read.subscribe`.

[Principals and verbs](#principals-and-verbs) defines both.

## An example

```text
# A small notes app.
glade-app v1
app notes

binding notes.list    value share commons latest
binding notes.edits   log   share commons from-cursor
binding notes.body    crdt  share commons from-cursor shape-profile=text_crdt
binding notes.cursor  value share private latest
binding notes.preview value share commons ttl ttl=10m

service notes notes.ops

seed owner ws-notes read.*,notes.*

workspace ws-notes notes
```

A node loads the files named by its `--app` flags when it starts with a profile,
for example `glade-node --profile local --app notes.glade`. The flag may
repeat, once per app: an app is declared by one file, and a node given two
files that name the same app refuses to start, naming both files. The shipped
[`apps/grazel-app.glade`](../apps/grazel-app.glade) is a longer example, with
comments.

## Grammar

```text
glade-app v1                # the header
app <name>                  # exactly once, before any other declaration
binding <glade_id> <shape> <authority> <zone> <retention> [ttl=<duration>] [shape-profile=<profile>]
service <name> <exchange-glade-id>
seed <principal> <share> <verb[,verb...]>
revoke <principal> <share>
workspace <share> <name>
# a comment runs from `#` to the end of the line
```

- One declaration per line. Tokens are separated by spaces or tabs, and extra
  spaces are ignored, so columns may be aligned.
- `#` starts a comment wherever it appears, including after a declaration, and
  the comment runs to the end of the line. A token therefore cannot contain
  `#`. Blank lines are ignored.
- The first line that is not blank or a comment is the header: write
  `glade-app v1`. `glade-app v0` names the old language: a file headed with it
  still loads, with a warning that names the header to write, and no release is
  scheduled to stop loading it. The node reads both headers with one grammar,
  so a `glade-app v0` file may use every directive, token and key on this page,
  the keyword tail and `crdt` included. The header decides only how a zone or a
  retention that `glade-app v1` does not accept is treated (see
  [The zone](#the-zone) and [The retention](#the-retention)), and whether a
  `key=value` entry standing where either goes is refused (`v1`) or kept as
  written with a warning (`v0`).
- `app <name>` comes next, exactly once. Every `binding` and `service` record
  the file registers carries this name. An app is declared by one file: the
  node takes the file's `binding` lines as the app's whole set, so two files
  loaded at one start may not name the same app.
- Every directive takes exactly the tokens shown, and none has a default, so a
  line with a token missing or extra is refused. The one optional part of any
  line is a binding's keyword tail, the entries in brackets above (see
  [The keyword tail](#the-keyword-tail)).
- A glade id may appear once per file, across `binding` and `service` lines. A
  share may appear in one `workspace` line per file.
- A file that breaks a rule stops the node from starting, and so does an
  `--app` path the node cannot read. The node prints the refusal to stderr as
  `<file>: line N: …`, or as `<file>: …` where no single line is at fault, and
  exits with status 1:

  ```text
  notes.glade: line 5: unknown authority `shared` (one of ["share", "external"])
  ```

  The node reads every file before it writes anything, so a refused start
  leaves its store as it was. A file that loads can still carry warnings,
  which the node prints as `<file>: warning: line N: …` before it goes on.

**Spelling.** Multi-word tokens use the hyphen: `glade-app`, `from-cursor`,
`shape-profile`. Every multi-word token in the shipped app files does
(`ws-razel`, `glade-gyld`), and none uses an underscore. The two profile names
are the exception: `snapshot_delta` and `text_crdt` are the shape catalogue's
own names (GDL-041), written with the underscore exactly as shown.

### `binding`: a surface

`binding <glade_id> <shape> <authority> <zone> <retention>` declares a surface.
It has five tokens after `binding`, all required, and then may carry a keyword
tail.

| Token | What to write |
| --- | --- |
| `<glade_id>` | The surface's id: any single token. Dotted names such as `term.log` are a convention, not a rule. |
| `<shape>` | `value`: one value; concurrent writes resolve last-writer-wins. `log`: an append-only log, read from a cursor. `swmr`: one writer, many readers, as snapshots plus deltas. `crdt`: many writers whose concurrent edits merge rather than one overwriting another; the line must name its profile, `shape-profile=text_crdt`. The node refuses every other shape: `message`, `window` and `atom` are recognised and reserved, `stream` is recognised, and none of them can be bound; an exchange is declared with `service`, not `binding`. |
| `<authority>` | `share`: the share is the source of record. `external`: the share caches truth from an outside source. `external` is accepted with a warning: the file cannot name the source yet, so the binding registers and nothing acts on it. |
| `<zone>` | `commons` or `private`. See [The zone](#the-zone). |
| `<retention>` | `latest`, `from-cursor` or `ttl`. See [The retention](#the-retention). |

### The keyword tail

After its five tokens a binding line may carry `key=value` entries, in any
order, with no spaces around the `=`, each key at most once. There are two
keys.

| Key | What to write |
| --- | --- |
| `ttl=<duration>` | How long the surface's records last: a whole number above zero and exactly one unit, `ms`, `s`, `m`, `h` or `d`, with no space: `ttl=500ms`, `ttl=30s`, `ttl=10m`, `ttl=1h`, `ttl=7d`. One unit only, so write `ttl=90m`, not `ttl=1h30m`. It goes only on a line whose retention is `ttl`. |
| `shape-profile=<profile>` | The profile the shape runs with, spelled exactly: `snapshot_delta` (over `swmr`) or `text_crdt` (over `crdt`). A `crdt` line must carry `shape-profile=text_crdt`. A `swmr` line may carry `shape-profile=snapshot_delta`, or nothing, which means the plain engine. A `value` or `log` line takes none. |

For example:

```text
binding notes.preview value share commons ttl ttl=10m
binding notes.body    crdt  share commons from-cursor shape-profile=text_crdt
```

The node refuses, with the line number: an entry that is not `key=value`; a
key other than these two, which the message names; a key written twice; a
duration or a profile it does not know; `ttl=` on a line whose retention is not
`ttl`; a profile on a shape it does not fit; a `crdt` line without its profile;
and, in a file headed `glade-app v1`, a `key=value` entry standing where the
zone or the retention goes, which means one of the five tokens is missing. A
file headed `glade-app v0` keeps such an entry as the zone or the retention,
as it always did, with a warning that it belongs in the tail, after all five
tokens.

**You learn the tail here, not from the node.** A valid five-token line is
never refused, so the one message that shows the tail, the template the node
prints for a line with a token missing, never reaches an author whose line is
right. The tail is in the grammar above, in this section, and in the grammar
comment of the shipped app files.

**The node validates the tail keys `ttl=<duration>` and `shape-profile=<profile>`
and records neither: no record carries a duration or a profile yet.** The
registered record holds the five tokens only.

**Where a `crdt` mount gets its profile today.** A glial mount of a `crdt`
surface reads the profile declared for its glade id, a `ShapeProfileDecl`
record, ahead of the mount's own `MountConfig.crdtProfile`. No node registers a
`ShapeProfileDecl` yet, so today the profile comes from
`MountConfig.crdtProfile`: the application mounting the surface sets it to
`text_crdt`, or glial refuses the mount. The `shape-profile=text_crdt` a `crdt`
line must carry is checked by the node and reaches no mount.

### `service`: an exchange

`service <name> <exchange-glade-id>` declares an exchange: a directed
request/response surface, `<exchange-glade-id>`, answered by the service
`<name>`. Each request is answered by a single provider, the one attached on
the node that serves the request's share: an exchange never fans out.

`<name>` names the provider that answers the exchange, such as `grazel` in
grazel-app.glade or `glade-gyld`, the supplier grazel starts, in
gyld-app.glade. It is kept with the declaration as data, and nothing reads it:
a request is routed by its share and the exchange's glade id alone, and the
provider that answers is whichever one attached to the exchange there, under
any name. `<name>` is not a principal and not a share, so no grant names it.

### Local transient channels

A node can mount one transient channel surface on an app workspace at
startup with `--local-channel SHARE/SURFACE` and
`--local-channel-provider-key-file PATH`. Use the local loopback profile
without peers or relays. The app MUST declare the workspace named by
`SHARE`. The channel mount uses startup configuration.

The provider sends `Subscribe` for that share and surface with the exact
32-byte attachment capability from the key file in `key`. The node MUST
refuse an incorrect capability and a second provider that tries to replace
an active attachment. A caller sends `ChannelOpen` for that share and
surface with an absent key. Each accepted channel binds the caller to that
provider until close. A caller or provider disconnect ends its channels.

`ChannelData` is delivered only to the other endpoint and MUST NOT enter the
operation store or replication path. A channel has no replay after close or
restart. Providers SHOULD authenticate the caller at the application
boundary before receiving or returning protected content.

### `seed`: a starting grant

`seed <principal> <share> <verb[,verb...]>` grants `<principal>` the listed
verbs on `<share>`. Verbs are separated by commas with no spaces, and a verb may
be a pattern such as `read.*` ([Principals and verbs](#principals-and-verbs)
says what each token means). At registration a seed becomes an ordinary grant
record, and a revocation always wins over it, even when the file is loaded
again: see [`revoke`](#revoke-withdrawing-grants). The node checks grants when
another node reads a share it serves, but not yet when a client does: see
[Principals and verbs](#principals-and-verbs).

`<share>` is the workspace share the app's surfaces live on, the share a
`workspace` line declares (`ws-notes` in the example above), not a share named
after the app. The node checks the seeds of all the files it loads at a start
together: a seed whose share no `workspace` line in any of them declares is
reported on its line, as a warning, and its grant still registers. A file whose
line 7 is `seed owner notes notes.*` is told:

```text
notes.glade: warning: line 7: no loaded `workspace` line declares the share `notes`; the grant registers, but a seed names a workspace share (expected on a node that reads a share another node serves)
```

The warning is expected on a node that reads a share another node serves: its
seeds grant its own clients on that share, and it must not load the share's
`workspace` line, which would make it claim the share.

The shipped `grazel-app.glade` did not follow this until Step 4.3 of
`dev-docs/GladeFirstSlicePlan.md` in the glade-wz workspace: its two seeds
named the app, as `seed owner grazel …`. They now name `ws-razel`, and the
file's `revoke owner grazel` line withdraws the grants the old lines made.

### `revoke`: withdrawing grants

`revoke <principal> <share>` withdraws every grant `<principal>` holds on
`<share>`, whatever its verbs and wherever it came from: a seed in this file or
another, or a grant made any other way. At registration the line becomes an
ordinary revocation record, and, as for a seed, loading the file again
registers nothing new.

- **A revocation wins for good.** A revocation of a principal on a share wins
  over every grant of that pair, made before it or after it. A later `seed` of
  the same principal and share still registers a grant, and the grant allows
  nothing. No line undoes a revocation.
  A `seed` that a `revoke` line among the files loaded at the same start
  cancels is warned on the seed's line, naming the `revoke` line.
- **Its share need not be a workspace share**, and the node does not warn about
  it: a revocation names the share the grants it withdraws name, and
  withdrawing grants on a share that nothing serves is one of its uses. For
  example, `revoke owner grazel` withdraws the grants of the old
  `seed owner grazel …` lines, which named the app rather than its workspace
  share.
- **It acts from the node's next start, on that node alone.** A node reads its
  app files only when it starts, and a revocation, like a grant, counts only on
  the node that registered it.
- **An older node refuses the line.** A node built before `revoke` existed
  refuses a file that carries it, with `` line N: unknown declaration `revoke` ``,
  and does not start. Update the node before you add the line.

### `workspace`: the share this app serves from

`workspace <share> <name>` names the workspace share this app serves from and
gives it a display name. The node that loads the file registers itself as the
share's host and claims the share while it runs: this is the line that makes a
declared surface routable.

## The zone

The zone, token 4 of a binding line, says who converges on a surface: everyone
together, or each person on their own.

| Zone | Meaning |
| --- | --- |
| `commons` | Everyone who reaches the surface on its share converges on one copy. |
| `private` | Keyed to the principal: each person has a copy of their own. |

**Choosing.** Ask whether everyone should see the same data. If so, as for a
document body, a chat, a workspace tree or a build's output, write `commons`;
nearly every surface is `commons`. If each person should have their own, as for
a selection, a cursor or a draft, write `private`.

**Do not rely on `private` for confidentiality yet.** Only the grip-share binder
honours it. glial mounts do not produce the per-person key, so a surface
declared `private` and mounted through glial converges in the commons partition,
where everyone shares it.

**There is no default.** A binding line needs all five tokens after `binding`.
Leaving the zone out of a line without a tail leaves four, and the node refuses
the line with its line number and the template
`binding <glade_id> <shape> <authority> <zone> <retention> [ttl=<duration>] [shape-profile=<profile>]`.
On a line with a tail, the node refuses the tail entry that then stands where a
token goes. No zone is assumed.

**A mount does not override the zone you write.** The grip-share binder uses the
declared zone, and falls back to its manifest's zone only for a declaration that
has none. On the glial path the mount's zone fill never reaches the wire.

**Checking.** The node checks the zone in a file headed `glade-app v1`, the
header to write: any value other than `commons` or `private` is reported with
its line number and the two values. For now the report is a warning that says
a later node release refuses the line, and the node stores the zone as written
and starts. glade-node has had no release yet (its version is `0.0.0`): its
first release reports such a zone as a warning, and the release after that
refuses the file. A file headed `glade-app v0`, the old language, still loads
as it always did, with a warning that its header names the old language and
that you should write `glade-app v1`, plus a warning for each zone
`glade-app v1` does not accept. A `glade-app v0` file is never refused for its
zone.

## The retention

The retention, token 5 of a binding line, says how much of a surface's history
is kept.

| Retention | Meaning |
| --- | --- |
| `latest` | The surface keeps one value, and the last write wins. |
| `from-cursor` | The surface keeps its history, and a subscriber resumes from a position (a cursor) rather than from the newest value. |
| `ttl` | The surface's records expire after a duration. |

**Which to write** follows from the shape you wrote on the same line:

| Shape | Write | Because |
| --- | --- | --- |
| `value` | `latest` | A setting or a status, read at its current value. |
| `log` | `from-cursor` | An append log or an output stream: a reader resumes where it left off. |
| `swmr` | `from-cursor` | Single-writer state such as a workspace file tree is resumed, not last-write-wins. |
| `crdt` | Whatever matches how the surface is read | `from-cursor` if a subscriber resumes a history; `ttl` if its entries expire. Never `latest` by reflex: `latest` does not mean "the merged value". It keeps one value and lets the last write win, which is the opposite of a merge. |

No shipped app file declares a `crdt` surface yet, so there is no line to copy
the retention from: make the choice on purpose. The line also needs its profile,
`shape-profile=text_crdt`.

**`latest` is the one to be careful with.** It is legal on every shape, so
nothing warns you: on a `log` it declares that only the newest entry matters,
which turns an append log into a single value.

**`ttl` says how long in the tail.** It is the answer for a surface whose
entries should expire, such as a cache, on any shape. Write the duration as the
tail's `ttl=` key, for example
`binding notes.preview value share commons ttl ttl=10m`. A bare `ttl`, with no
`ttl=` entry, stays legal under either header and names no duration.

**`windowed` is not a retention.** A window, such as the last screenful of a
terminal, is a projection the application makes over a base shape, not
something the surface keeps. Where a file said `windowed`, write `from-cursor`
for the history and keep the window in the app.

**Spelling.** Write `from-cursor`, with a hyphen. `from_cursor`, with an
underscore, is how the contract (`glade-decl`) and the stored record spell it:
the node stores a file's `from-cursor` as `from_cursor`. Do not write the
underscore in a file.

**Retention is declarative.** Nothing enforces it yet: no node or client trims
or expires a surface by its retention today, whatever duration `ttl=` names.
Write the value that says how the surface is read.

**Checking.** The node checks the retention in a file headed `glade-app v1`,
the header to write: it must be one of the three values above, spelled as they
are here. Any other value is reported with its line number: `windowed` and
`from_cursor` are each told to write `from-cursor`, and any other value is told
the three. For now the report is a warning that says a later node release
refuses the line, and the node stores the retention as before (`from-cursor`
as `from_cursor`, anything else as written) and starts. As for the zone, the
first glade-node release reports such a retention as a warning and the release
after that refuses the file. A file headed `glade-app v0`, the old language,
still loads as it always did, with the header's warning and, for each
retention `glade-app v1` does not accept, a warning naming what to write and
`glade-app v1`, the version it changed in. A `glade-app v0` file is never
refused for its retention.

## Principals and verbs

A `seed` line names a principal and the verbs it is granted, and a `revoke`
line names a principal. This section says what the tokens mean, which is what
the node checks.

**Where grants are checked.** A node checks the grants it registered itself,
from the app files it loads. A grant registered on another node counts only
there.

- **Another node reading a share this node serves** needs a grant to its node
  id: to read, `read.subscribe`, and for a request on an exchange, the
  exchange's glade id. `seed <node-id> ws-razel read.*,gwz.*` lets that node
  read `ws-razel` and use `gwz.ops` there. Without a grant it is refused, and
  what it asks for is not served. The `home` share, where grants are kept,
  needs no grant.
- **Another node writing to a share this node serves**, for its own clients,
  needs `write.append` too, and its writes ride its read, so
  `seed <node-id> ws-razel read.*,write.*` lets it read and write there.
  Without the write verb each of its writes is refused, and none is kept.
- **A client** (a browser tab or a supplier on the node's websocket) is
  checked only when the node starts with `--enforce-client-grants`, which is
  off by default: by default everything a client reads is served, as before.
  With it, a client reads a share other than `home` only if the principal its
  Hello names holds `read.subscribe` there, and writes there only if it holds
  `write.append`; the node says so when it starts, with
  `client grants enforced: …`. A client's exchanges are not checked either
  way.
- A node that cannot read its own grants refuses every check, and says so when
  it starts, with `grants unavailable: …`.

**Principals.** A principal is one token, naming who holds a grant.

| Principal | Meaning |
| --- | --- |
| `owner` | The node's owner, the person the node runs for. |
| 64 lower-case hexadecimal digits | A node: the id a node prints when it starts, on its `node <id>` line. A grant to a node is how the node that serves a share lets another node read it. The id comes from the node's key, so a grant to it is written again if that node's key is replaced. A client whose Hello names such a token binds no principal. |
| any other token | Whoever a client names in its Hello. The node takes the name on the client's word: it does not yet check who the client is. |

When clients are checked, a client that names no principal, or names a node's
id, holds no grant.

**Verbs.** A verb names what a grant allows on its share.

| What is asked | Verb |
| --- | --- |
| reading a surface | `read.subscribe` |
| writing to a surface | `write.append` |
| a request on an exchange | the exchange's glade id, such as `gwz.ops` |

A verb `p.*`, where `p` is not empty, is a pattern: it allows every verb that
begins with `p.`. So `read.*` allows `read.subscribe`, `write.*` allows
`write.append`, `gwz.*` allows `gwz.ops`, and `gyld.*` allows `gyld.ops`. Any other verb allows only itself.

Two spellings are warned on their line, and the line still registers: a verb
with a `*` anywhere but at the end of a pattern `p.*`, such as `*`, `.*`,
`read*` or `*.x`, since such a `*` matches only a `*` (the warning names each
such verb); and a principal of 64 hexadecimal digits with a capital letter,
which names no node, since a node's id is lower-case (on a `revoke` line too).
An empty verb, as in `read.*,`, is warned too: it allows nothing.

## Changing or deleting a line

A node reads its app files only when it starts, so an edit takes effect at the
next start. Registration is by difference: a declaration whose record the node
already holds is skipped, so loading an unchanged file registers nothing new.

An app is declared by one file. The node takes a file's `binding` lines as the
whole set its app declares, so two files naming one app would withdraw each
other's surfaces at every start. A node given two such files refuses to start,
before it writes anything, and the message names both files.

### `binding` lines

- **The newest declaration wins.** Binding records are folded per app and
  glade id, and the newest is that app's declaration of the surface; per glade
  id, the newest declaration still live across apps is the live one. So a
  changed line replaces the surface's declaration. The records it replaces stay
  in the store, and the node no longer treats them as declared. Two apps may
  declare one glade id: the node does not warn, and the newer live declaration
  stands.
- **A deleted line retracts its surface, for its own app only.** When a
  `binding` line is deleted from a file, the node records a retraction of the
  surface at its next start, but only of the declaration registered under the
  app that file names in its `app` line. A declaration made under another app
  is never touched, and if one is still live it becomes the surface's live
  declaration. Putting the line back declares the surface again.
- **A file that is not loaded retracts nothing.** A surface stays declared on a
  boot that leaves its file out, so a surface that a supplier will serve later
  stays declared. grazel, for instance, loads `gyld-app.glade` only when its
  gyld leg is on, and gyld's surfaces stay declared while the leg is off.
- **Renaming the `app` line starts another app.** The file's lines register
  under the new name, and the old name's declarations stay live, because no
  file the node loads names that app any more. So a line deleted later, under
  the new name, can bring back the old app's declaration of the same surface,
  as it was before the rename.
- **Retiring an app.** To withdraw every `binding` surface an app declared,
  start the node once with a file that names the app and has no `binding`
  lines: each of the app's `binding` declarations is retracted, and the file
  can then be left out. Nothing else is withdrawn: the exchange each of the
  app's `service` lines declared stays declared and routable, and the app's
  workspace entry and seed grants stay (see [Other lines](#other-lines)); a
  `revoke` line withdraws a seed's grant.
  Retiring the old name this way is how to rename an app without leaving its
  `binding` declarations live; the old name's `service` declarations stay.
- **The node stores the retention in the contract's spelling.** Whichever
  spelling the file uses, the stored record says `from_cursor`. So on a node
  whose records were written before it did this, each binding that says
  `from-cursor` is registered once more on the first start, now stored as
  `from_cursor`, and the fold makes that new record the live one.

### Other lines

`glade-app v1` gives `service` and `workspace` lines no retraction. That was
decided, not missed: the format's rule for deleted lines covers `binding` lines
only (ruling R9 of `dev-docs/glade/GladeDeclReconciliation.md` in the glade-wz
workspace), and whether a later format adds one is an open question.

- Deleting a `service` line retracts nothing: the exchange stays declared, and
  so stays routable.
- Deleting a `workspace` line: from its next start the node no longer serves
  the share, because at start it serves the shares its loaded files declare,
  so it stops claiming it. The registered entry that names the node as an
  eligible host of the share stays.
- Deleting a `seed` line does not withdraw the grant it made. A `revoke` line
  for its principal and share does (see
  [`revoke`](#revoke-withdrawing-grants)), and a revocation always wins over a
  seed.
- Deleting a `revoke` line restores nothing: the revocation stays, so its
  principal still holds no grant on its share.

## See also

- [`dev-docs/GladeGrazelAttachNotes.md`](../dev-docs/GladeGrazelAttachNotes.md):
  engineering notes on the parser and on registration.
- `dev-docs/glade/GladeDeclSurface.md` in the glade-wz workspace: the
  declaration vocabulary these tokens come from, including its `Domain` /
  `Zone` and `Retention` rows.
- [`node/src/appdecl.rs`](../node/src/appdecl.rs): the parser.
