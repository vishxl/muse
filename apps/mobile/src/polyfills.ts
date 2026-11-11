// Copied from @copilotkit/react-native/polyfills — SSE streaming needs
// ReadableStream/TextDecoder on native Hermes; browsers already ship them.
// ponytail: only guarded installs; if the native target ever needs more
// (crypto/dom/location), port the rest of CopilotKit's polyfill set.
// @ts-expect-error text-encoding ships no types; its named exports match the DOM globals.
import { TextDecoder, TextEncoder } from "text-encoding";
import { ReadableStream, TransformStream, WritableStream } from "web-streams-polyfill";

const g = globalThis;
if (typeof g.ReadableStream === "undefined")
  (g as { ReadableStream?: unknown }).ReadableStream = ReadableStream;
if (typeof g.WritableStream === "undefined")
  (g as { WritableStream?: unknown }).WritableStream = WritableStream;
if (typeof g.TransformStream === "undefined")
  (g as { TransformStream?: unknown }).TransformStream = TransformStream;
if (typeof g.TextEncoder === "undefined")
  (g as { TextEncoder?: unknown }).TextEncoder = TextEncoder;
if (typeof g.TextDecoder === "undefined")
  (g as { TextDecoder?: unknown }).TextDecoder = TextDecoder;
