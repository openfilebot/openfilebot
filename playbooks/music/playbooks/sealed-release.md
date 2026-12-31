# Sealed Release Playbook

1. **Acquire** — `skills/acquisition` (prowlarr_search → download_file, verify FLAC).
2. **Chapter** — `skills/chaptering` (ffmpeg encode + mutagen CHAP/CTOC).
3. **Seal** — `skills/release-gating` (Haven AOL on Sepolia, USDC gate).
4. **Pin + link** — pin sealed payload (IPFS/Filecoin), create Arkiv entity.
5. **Verify** — trial-decrypt; release is done only on byte-identical output.
