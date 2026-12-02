"""The voice service's downloaded model files, pinned by SHA-256 (standard library only).

Model files come from the internet (Hugging Face, GitHub releases). Each is checked against the hash
it had when this release was tested before it is loaded, so a file swapped upstream or in the cache
is refused instead of run. Hugging Face files are also fetched at a fixed revision (a commit hash).
voice/models.sha256 holds the same for the files setup.sh downloads (checked with sha256sum -c).
"""
import hashlib
import os
import sys

# Pocket TTS (pocket-tts==4.0.1, its default "english" model, no voice cloning) and the
# peter_yearsley voice: (repo, path in the repo, revision, sha256, bytes).
POCKET = [
    ("kyutai/pocket-tts-without-voice-cloning", "languages/english/model.safetensors", "a7056f505a4a8ca72d8b5fb1440071d6f1a35739", "4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d", 219029196),
    ("kyutai/pocket-tts-without-voice-cloning", "languages/english/tokenizer.json", "00eac05ed3d16bdc3f6b5d598874019c34a89214", "f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687", 245020),
]
POCKET_VOICES = {
    "peter_yearsley": ("kyutai/pocket-tts-without-voice-cloning", "languages/english/embeddings/peter_yearsley.safetensors", "a7056f505a4a8ca72d8b5fb1440071d6f1a35739", "f0eb3f23bb8e2ce5203a27ee4369ebeba07eda564cecebd84ccbdb4d9507cbca", 3639088),
}


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def check_file(path, want):
    got = sha256_of(path)
    if got != want:
        sys.stderr.write(f"{os.path.basename(path)} does not match its pinned SHA-256 (expected {want}, got {got}): refusing to load it. Delete it so it downloads again, or check where it came from.\n")
        sys.exit(3)


def pocket_files(voice, download):
    """Fetches (from the cache when there) and checks the Pocket model files and, when it is pinned,
    the voice. download(repo, filename, revision) -> local path (huggingface_hub.hf_hub_download).
    Returns the names of files that have no pin (a voice other than the pinned ones)."""
    unpinned = []
    files = list(POCKET)
    if voice in POCKET_VOICES:
        files.append(POCKET_VOICES[voice])
    else:
        unpinned.append(voice)
    for repo, name, revision, sha, _size in files:
        check_file(download(repo_id=repo, filename=name, revision=revision), sha)
    return unpinned
