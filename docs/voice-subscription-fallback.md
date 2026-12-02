# Voice subscription fallback

Claude remains the primary voice model. When its request fails before any reply content or tool block has started, the same instructions, call history and pending tool results go to Codex through the ChatGPT subscription Responses endpoint. The Codex model defaults to `gpt-6.1-sol` and can be set with `VOICE_CODEX_MODEL`.

No paid OpenAI API key is read. The service reads the existing Codex CLI login from `~/.codex/auth.json` (or `CODEX_AUTH_FILE`) on each fallback request. Existing Codex tooling owns token refresh; the voice service does not rotate accounts or implement refresh grants. On a 401 it asks the installed `codex app-server` for `account/read` with `refreshToken: true`, then re-reads the credential file and retries once. This refresh-only managed-auth request starts no model thread or inference. The child process is bounded and stopped afterwards.

A partial reply is never replayed through a second provider. Cancellation propagates without starting fallback. Tool calls are only executed after a complete model stream, and complete Codex function arguments are mapped to the existing call tool format. Both providers failing produces a spoken failure notice as well as a visible one. The unanswered request and pending results remain available.

Call usage stores totals plus token buckets per responding model. Older calls without buckets retain their existing usage calculation.

Verification:

    voice/.venv/bin/python -m unittest discover -s test -p voice_transport_test.py -v
    npm run check

The Python tests use mock provider responses and the actual Call implementation, without loading the speech models. Live acceptance additionally requires a real browser microphone recording through the call screen, real transcription, actual subscription fallback, speaker playback and a second turn. Tests never submit fabricated answers into a real task's question set.

The live health endpoint includes both `model` and `fallback_model`. Provider transitions are logged as `voice fallback`, without credentials or request bodies.
