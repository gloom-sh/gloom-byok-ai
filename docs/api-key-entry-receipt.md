# API key entry: acceptance receipt

Checked at commit 809cf2e, the code in this PR. The commit that adds this file changes nothing else.

- **Key:** a fake key only, `fake-receipt-key-7f3a9c` (23 characters).
- **Profiles:** throwaway, with telemetry off. `GLOOMBERB_HOME` and `HOME` both pointed into the profile, and the profiles were deleted afterwards.
- **App:** run from source in a 150x45 terminal.

## Older app: gloomberb 4172ad1, the revision CI pins

AI Agent settings show no API key rows, only the account rows that were there before:

```
Claude account            Connect
OpenAI (ChatGPT) account  Connect
GitHub Copilot account    Connect
xAI / Grok account        Connect
```

## App with the masked field: gloom-sh/gloomberb#3296 at 7c135b7

The same account rows show, plus **Anthropic API key**, **OpenAI API key**, **Gemini API key**, **xAI API key** and **OpenRouter API key**, each set to **Add key**.

On **Gemini API key**, I chose **Add key**, typed the fake key and pressed Enter. Google checked the key for real and rejected it. The row then read "Key not saved" with the note "Google Gemini did not accept this API key."

| Checked | Result |
| --- | --- |
| Screen with the prompt open | The field is drawn as 23 `*`. The key does not appear. |
| `gloom remote get ui://tree` with the prompt open | The key does not appear. The password field "Gemini API key" lists `value: "***********************"`. |
| Terminal scrollback (stdout and stderr) for the whole session | The key does not appear. |
| The app's debug log, exported after the attempt | 92 entries, none holding the key. |
| Files under the profile (config, cache database, home) | None hold the key. |
| `config.json` | Same SHA-256 before the prompt opened and after the rejection. |
| `ai/credentials.json` | Not created. |

## Desktop bridge

The desktop view sends the key to the Bun process as the `ai.runner` `saveApiKey` operation.

- **The operation, run directly:** `gloom api invoke ai.runner.saveApiKey` on the same profile runs the same Bun-side operation, with `{"providerId":"google","apiKey":"<fake key>"}`.
  - It answered `error: Google Gemini did not accept this API key.`, and the answer does not hold the key.
  - No file under the profile holds it, and `ai/credentials.json` was not created.
- **Test in `pi/host.test.ts`:** "on the desktop, the key crosses to the Bun process only as the saveApiKey payload, and nothing that comes back holds it".
  - It sends the real bridge host through the capability's handlers.
  - For both a rejected key and a saved one, the key crosses only as the `saveApiKey` payload. No answer, error, console output or catalog holds it.
- **The host's own reports:** the RPC timing report (`src/renderers/electrobun/bun/desktop/rpc-timing.ts`) and the timeout report (`src/renderers/electrobun/view/rpc-timeout.ts`) name a desktop request by its method, capability and operation only, never by its payload.
- **Not run:** the desktop window itself. The desktop app does not build from source on the test machine.

## Review fixes

- **Redirects:** in the test "a redirect is not followed, so the key's header never reaches a second address", a local server answers the check with a 302 to a second local server. One request is sent, the second server gets none, and nothing is saved.
  - Without `redirect: "manual"`, Bun (1.3.14) follows a redirect to another origin and sends the key's header there. I checked this with two local servers on different hosts and ports.
- **429:** in the test "a key that cannot be checked leaves the credential already saved untouched", a 429 refuses the new key, and the key saved before it stays.
- **Checks:** `bun run typecheck` is clean. `bun test` gives 109 pass, 0 fail.
