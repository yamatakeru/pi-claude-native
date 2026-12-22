# Startup

Claude Native registers synchronously with an empty catalog. The extension factory starts no processes, sockets, timers, or web requests. The streaming API is registered independently of the catalog, so an empty catalog does not disable dispatch. The request transport remains lazy.

## Catalog initialization

- Cache-only refresh restores a previously verified snapshot from Pi’s model store. It runs no CLI probes or web requests.
- Restored entries are labeled `last verified snapshot`. A fresh offline install has no Claude Native models.
- Interactive Pi starts live refresh after the editor is ready. Claude Native uses this lifecycle, not an extension startup hook.
- Live refresh loads discovery modules asynchronously. It uses a supervised child for the Claude Code picker and asynchronous requests for public Anthropic documentation.
- The Claude Code picker fails after 10 seconds without output, and Anthropic's documentation after 12 seconds. While Claude Code refreshes its login, the picker waits for it, at most 35 seconds. A refresh ends after 60 seconds in any case and honors Pi’s abort signal. Documents have a 2 MiB limit. At most four model pages load concurrently.
- Successful refresh persists verified metadata. Repeated refreshes reuse it for 15 minutes unless forced.
- Missing required metadata excludes the affected model with a warning. Mid-conversation tool changes, `xhigh` and `max` are optional: without a confirmation the model stays in the list, and a warning names what is off or was kept. A refresh failure reports the error and deletes the snapshot. There is no pinned fallback.

On a fresh installation, start interactive Pi, open `/model`, and wait for Claude Native catalog refresh. Only then select a Claude Native model from the command line. `pi update --models` refreshes catalogs without loading extensions, so it does not initialize Claude Native (checked in Pi 1.3.0 and in the Pi 1.5.0 source). A saved snapshot supports later offline and non-interactive invocations.

## Lazy loading

The stream wrapper imports `@earendil-works/pi-ai/compat`, which Pi resolves for extensions. It does not import the incompatible `@earendil-works/pi-ai/api/lazy` subpath. Discovery and transport modules stay outside the extension load path.

## Verification

The installed-Pi harness checks offline model listing and verifies that no Claude child starts. Paid scenarios verify fresh requests and complete-session forks through the user’s real Pi executable.

Offline listing is not an interactive editor-readiness benchmark. The harness does not promise zero extension overhead. See [testing.md](testing.md).
