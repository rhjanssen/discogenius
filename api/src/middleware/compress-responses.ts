import compression from "compression";

/**
 * A large artist page is megabytes of JSON. An event stream is left alone: it
 * would otherwise wait until there is enough to compress.
 */
export const compressResponses = compression({
  filter: (req, res) => !String(res.getHeader("Content-Type")).startsWith("text/event-stream")
    && compression.filter(req, res),
});
