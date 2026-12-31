# Optional rhythm build

Only the OpenFileBot checkout is needed. From its root run:

~~~sh
wslc build -f docker/Dockerfile.mausbot --build-arg WITH_RHYTHM=1 -t openfilebot-rhythm:local .
~~~

Both Dockerfiles and CI use [the same pinned sources](../media-sources.sh).
The standalone downloader is always installed. WITH_RHYTHM defaults to 0:
the GUI keeps its existing StepMania tools unless you enable the new bundle.
With WITH_RHYTHM=1 the native image adds rhythm_search to the agent profile;
the GUI mounts the bundle only in acp-guitar and acp-stepmania.
To verify both plugins without an image build, run `sh docker/test-media.sh`
with pnpm 12, Node 24+, Git, Python 3 and FFmpeg installed.

The rhythm build gives Stepper and Fretboard the same rhythm_search tool.
Set HAVEN_DOMAINS=music,movies,tv,games,stepmania,guitar to include Fretboard,
or HAVEN_DOMAINS=guitar,stepmania for just these two. Guitar is not in the
default fleet. The existing wallet indices are unchanged; guitar uses 6.
Do not activate guitar on a standard image.

Optional read-only inputs at startup:

- /data/domains/guitar/rhythm/catalog.db: existing Ignition catalog.
- /data/domains/guitar/rhythm/downloads.db and files/: matching completed downloads.
- /data/domains/{guitar,stepmania}/rhythm/catalog.json: authorized inventory,
  using the schema in the dsh-rhythm README. Keep files beside the inventory.

Without an inventory the public guitar provider is metadata-only. Public dance
packs have download refs. The specialists do not require an agent-facing
conversion or packaging step. Search is not publication approval.
