# Codex patch grammar

The model receives the 578 bytes of `codex-rs/core/assets/tools/apply_patch.lark` from OpenAI Codex commit `0122b120cd7d8375676ea2e72e113c2f892343b0`. The SHA-256 digest is `d6367f4826ed608c424b0a308f3d6163527df63c22513d089b91863552f8bfeb`. The vendored file adds the required three attribution lines before those bytes. Hudson reads the grammar after that header for both tool registration and upstream drift checks. The upstream Apache-2.0 licence and NOTICE accompany the grammar.
