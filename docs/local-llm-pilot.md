# LLM-jp 4.2 local pilot (2026-12-27)

Opt-in, experimental, text-only. The shared catalog does not replace existing cloud defaults or enable automatic routing. Local API usage does not have a per-token charge from a model vendor; hardware, electricity and hosted GPU costs are separate. No claim of verified cost savings or frontier-model parity.

## Owner-controlled Mac only

1. Check architecture, available RAM and storage before installation. Q4_K_M weights are about 5.5 GB; actual runtime RAM is higher. 16 GB is a provisional pilot recommendation, not a measured requirement. On an older Mac, measure speed and memory; do not use a paid GPU without explicit budget approval.
2. Install a trusted Ollama release manually. Keep it bound to loopback; disable cloud features in `~/.ollama/server.json` (`"disable_ollama_cloud": true`, preserve other settings) or launch with `OLLAMA_NO_CLOUD=1`. Restart and check the log says cloud disabled. Confirm no unexpected network egress, and do not expose port 11434.
3. Download only the explicitly selected Q4_K_M model from the official LLM-jp repository, after checking provenance and available storage:
   `ollama pull hf.co/llm-jp/llm-jp-4.2-8b-thinking-GGUF:Q4_K_M`
   Check the model name / digest in `ollama list`. The adapters require an exact tag, not a user-supplied URL. If the runtime normalizes the tag or uses an unsupported template, stop and verify rather than loosening the check.
4. Enable the client process with `KOACH_LOCAL_LLM_ENABLED=1`. This is not permission to enable it in a cloud deployment or a multi-user web server. Never use real private or university data until the owner verifies institutional rules and local isolation. A local HTTP service is not itself proof of no egress; the server configuration is part of the acceptance gate.
5. Alfred (from repository root): `KOACH_LOCAL_LLM_ENABLED=1 python -m backend.local_llm --status`; then `printf '%s' '公開情報の短い要約を作って' | KOACH_LOCAL_LLM_ENABLED=1 python -m backend.local_llm`. The unified Python router also supports explicit override `llm-jp` and returns an error without cloud fallback. Existing university-data policy remains; no new public endpoint or default GUI route.
6. BridgeWorks: start the desktop test build from a shell with the opt-in variable; in AI Hub select **LLM-jp (Local)** only when available. Local inference connects from the Electron main process, not the configured remote Hub. Switching between cloud and local clears the conversation and draft after confirmation. Local chat does not use cloud transcription. It is not a replacement for Claude Code/Codex, nor a tool-using agent.

## Acceptance

First test with synthetic/public examples only: Japanese rewrite, translation, classification, summary against source, insufficient evidence, stop/error, and model offline. Compare accuracy, unsupported claims, latency, memory and actual cloud spend per accepted result. Maximum 24 messages/6 KiB text, 8192 context and 2048 output tokens to keep the first trial bounded. A truncated/incomplete response is an error, not an invitation to silently retry elsewhere. No tool calls, attachments, web search, or automatic cloud fallback. No real model inference or UI acceptance is implied by mock tests.

For Research Studio, keep its separate Mac-owner workflow; do not switch its engine, touch research files or change the transcription path based on this pilot. For consequential research conclusions, verify citations and calculations independently. Local models can hallucinate.

Rollback: unset KOACH_LOCAL_LLM_ENABLED and restart the client; cloud routing defaults remain unchanged. Do not delete research data or existing conversation files.

## Sources
- https://llmc.nii.ac.jp/llm-jp/blog/llm-jp-4-2-8b/
- https://huggingface.co/llm-jp/llm-jp-4.2-8b-thinking-GGUF (Apache 2.0)
- https://docs.ollama.com/api/chat
- https://docs.ollama.com/faq
