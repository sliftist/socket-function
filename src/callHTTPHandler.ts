import http from "http";
import tls from "tls";
import { CallerContext, CallType, FullCallType } from "../SocketFunctionTypes";
import { isDataImmutable, performLocalCall } from "./callManager";
import { SocketFunction } from "../SocketFunction";
import { gzip } from "zlib";
import zlib from "zlib";
import { formatNumberSuffixed, getRootDomain, sha256Hash } from "./misc";
import { getClientNodeId, getNodeId } from "./nodeCache";
import { createSingleton } from "./createSingleton";

// Shared across copies of this package, so the default HTTP call set through one copy is used by
//  the HTTP handler of any other copy. See createSingleton.
const defaultHTTPCall = createSingleton("callHTTPHandler.defaultHTTPCall", 1, () => ({ call: undefined as CallType | undefined }));

// Statuses where the spec forbids a message body, so we must not write resultBuffer
const BODYLESS_STATUS_CODES = new Set([204, 205, 304]);

export function setDefaultHTTPCall(call: CallType) {
    defaultHTTPCall.get().call = call;
}

export function getServerLocationFromRequest(request: http.IncomingMessage) {
    let host = request.headers.host;
    if (!host) {
        throw new Error(`Missing host in request headers`);
    }
    let port = 443;
    if (host.includes(":")) {
        port = +host.split(":")[1];
        host = host.split(":")[0];
    }
    return {
        address: host,
        // This is OUR location, so whatever they connected to us... we must be listening on!
        //  (and the localPort doesn't matter in this case)
        port,
    };
}

export function getNodeIdsFromRequest(request: http.IncomingMessage) {
    // TODO: Support passing signed proof of userCertificate via headers in the HTTP request.
    //  THAT WAY HTTP can have consistent nodeIds, instead of making them randomly every time!
    //  (This isn't needed or possible for websockets, but they stay open, so calling functions
    //      after they open to set the nodeId is possible, and preferred).
    let remoteAddress = request.socket.remoteAddress?.split(":").pop();
    if (!remoteAddress) {
        throw new Error(`Missing remoteAddress`);
    }
    const nodeId = getClientNodeId(remoteAddress);

    const serverLocation = getServerLocationFromRequest(request);
    // IMPORTANT! Not the actual local id, but is the id the client called
    const localNodeId = getNodeId(serverLocation.address, serverLocation.port);
    return { nodeId, localNodeId };
}

// Shared across copies of this package, so getCurrentHTTPRequest works even when the call was set
//  up by a different copy's HTTP handler. See createSingleton.
const requests = createSingleton("callHTTPHandler.requests", 1, () => new Map<CallerContext, http.IncomingMessage>()).get();
export function getCurrentHTTPRequest(): http.IncomingMessage | undefined {
    return requests.get(SocketFunction.getCaller());
}

function embedderPolicyFor(request: http.IncomingMessage) {
    if (SocketFunction.COEP !== "credentialless") return SocketFunction.COEP;
    let userAgent = request.headers["user-agent"] || "";
    let isWebKit = userAgent.includes("AppleWebKit/") && !userAgent.includes("Chrome/");
    return isWebKit ? "require-corp" : SocketFunction.COEP;
}

export async function httpCallHandler(request: http.IncomingMessage, response: http.ServerResponse) {
    try {
        // Always set x-frame-options, to prevent iframe embedding click hijacking
        response.setHeader("X-Frame-Options", "SAMEORIGIN");
        // Only frame-ancestors, as a full CSP would break our eval-based module loading
        response.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
        response.setHeader("X-Content-Type-Options", "nosniff");
        // Without this, the full URL (including classGuid/functionName/args in the query) leaks in the Referer to any third-party resource
        response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
        // Don't keep alive, to prevent issues with zombie sockets.
        response.setHeader("Connection", "close");

        // CORS bs (due to having to explictly allow subdomains)
        let corsAllowed = false;
        {
            response.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
            response.setHeader("Cross-Origin-Opener-Policy", SocketFunction.COOP);
            response.setHeader("Cross-Origin-Embedder-Policy", embedderPolicyFor(request));

            let origin = request.headers.origin;
            if (!origin && request.headers.referer) {
                // Referer is a full URL, but Access-Control-Allow-Origin must be a bare origin
                try {
                    origin = new URL(request.headers.referer).origin;
                } catch {
                }
            }
            let allowed = false;
            if (!origin) {
                // I guess it's a script, so just allow it (as it could easily set any header it wanted anyways)
                allowed = true;
                origin = "*";
            } else {
                let host = request.headers.host;
                if (!host) {
                    throw new Error("Missing host in request headers");
                }
                let hostDomain = getRootDomain(host);
                let originDomain = getRootDomain(origin);
                allowed = hostDomain === originDomain;
                if (!allowed) {
                    console.log(`Rejected CORS, hostDomain: ${hostDomain} !== ${originDomain}`);
                }
            }

            // Allow if it has no origin, as that means it isn't a CORS request?
            if (allowed) {
                response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
            } else {
                response.setHeader("Cross-Origin-Resource-Policy", "same-site");
            }

            response.setHeader("Vary", "Origin, Access-Control-Request-Headers, User-Agent");
            response.setHeader("Access-Control-Allow-Origin", allowed ? origin : "");

            // Browsers reject Allow-Credentials combined with a "*" origin, so don't emit that pair
            if (allowed && origin !== "*") {
                response.setHeader("Access-Control-Allow-Credentials", "true");
                response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
                response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Content-Length, X-Requested-With, x-uncompressed-content-length, Cookie");
            }
            response.setHeader("Access-Control-Expose-Headers", "x-uncompressed-content-length");
            corsAllowed = allowed;
        }

        // Preflights must never run the underlying call (they also arrive without credentials, so the call would be wrong anyways)
        if (request.method === "OPTIONS") {
            response.writeHead(204);
            return;
        }
        // The browser discards the response for disallowed origins anyways, so running the call would only produce side effects the caller can't even see
        if (!corsAllowed) {
            response.writeHead(403);
            return;
        }


        let urlBase = request.url;
        if (!urlBase) {
            throw new Error("Missing URL");
        }

        let protocol = "https";
        let url = protocol + "://" + request.headers.host + request.url;
        let loggingURL = url;
        try {
            loggingURL = new URL(urlBase).origin;
        } catch { }


        if (SocketFunction.logMessages) {
            console.log(`HTTP request (${request.method}) ${loggingURL}`);
        }
        let urlObj = new URL(url);

        let payload = await new Promise<Buffer>((resolve, reject) => {
            let data: Buffer[] = [];
            request
                .on("data", chunk => data.push(chunk))
                .on("end", () => resolve(Buffer.concat(data)))
                .on("error", (err) => reject(err))
                ;
        });

        const { nodeId, localNodeId } = getNodeIdsFromRequest(request);

        let caller: CallerContext = {
            nodeId,
            localNodeId,
        };

        let classGuid = urlObj.searchParams.get("classGuid");
        let functionName = urlObj.searchParams.get("functionName");
        let args: string | unknown[] | null = urlObj.searchParams.get("args");

        if (!classGuid) {
            let defaultCall = defaultHTTPCall.get().call;
            if (defaultCall) {
                classGuid = defaultCall.classGuid;
                functionName = defaultCall.functionName;
                args = defaultCall.args;
            } else {
                throw new Error("Missing classGuid in URL query");
            }
        }
        if (!functionName) {
            throw new Error("Missing functionName in URL query");
        }

        if (!args) {
            args = [];
        } else {
            if (typeof args === "string") {
                args = JSON.parse(args) as unknown[];
            }
        }

        if (payload.length > 0) {
            args = JSON.parse(payload.toString())["args"] as unknown[];
        }

        let call: FullCallType = {
            nodeId,
            classGuid,
            functionName,
            args,
        };

        if (isDataImmutable(call)) {
            /** ETag cache, BUT, hashes only the input. Only valid for fully immutable resources
             *      (ex data storage, as any endpoints that run code could have that code change).
             *      - Shouldn't be needed, but I am seeing chrome fail to cache a lot of requests,
             *          which could cost us multiple dollars in server costs from atlas.
            */
            response.setHeader("cache-control", "public, max-age=15206400, immutable");
            let hash = sha256Hash(Buffer.from(JSON.stringify(call)));
            response.setHeader("ETag", hash);
            if (request.headers["if-none-match"] === hash) {
                response.writeHead(304);
                if (SocketFunction.logMessages) {
                    console.log(`CACHED Immutable HTTP response (${request.method}) ${loggingURL}`);
                }
                return;
            }
        }

        requests.set(caller, request);
        let result: unknown;
        try {
            result = await performLocalCall({
                caller,
                call
            });
        } finally {
            requests.delete(caller);
        }

        let resultBuffer: Buffer;
        if (typeof result === "object" && result && result instanceof Buffer) {
            resultBuffer = result;
        } else {
            resultBuffer = Buffer.from(JSON.stringify(result));
        }

        let headers = (resultBuffer as HTTPResultType)[resultHeaders];

        // NOTE: Our ETag caching is only to reduce data sent on the wire, we evaluate the calls
        //  every time (so it is strictly a wire cache for HTTP, not a computation cache)
        if (SocketFunction.HTTP_ETAG_CACHE) {
            response.setHeader("cache-control", "private, max-age=0, must-revalidate");
            let hash = sha256Hash(resultBuffer);
            response.setHeader("ETag", hash);
            if (request.headers["if-none-match"] === hash) {
                response.writeHead(304);
                if (SocketFunction.logMessages) {
                    console.log(`CACHED HTTP response  ${formatNumberSuffixed(resultBuffer.length)}B  (${request.method}) ${loggingURL}`);
                }
                return;
            }
        }

        if (headers) {
            for (let headerName in headers) {
                // "status" is the status line, not a header, so don't emit it on the wire
                if (headerName.toLowerCase() === "status") continue;
                response.setHeader(headerName, headers[headerName]);
            }
            let status = headers["status"] ?? headers["Status"];
            if (status) {
                // Only set statusCode (NOT writeHead), as writeHead locks the header block, which would
                //  drop the Content-Type / Content-Length / compression handling below
                response.statusCode = +status;
                if (BODYLESS_STATUS_CODES.has(+status) || +status < 200) {
                    return;
                }
            }
        }
        // With nosniff set, an untyped response is unusable to the browser, so results without explicit headers need their actual type (JSON) declared
        if (!response.getHeader("Content-Type")) {
            response.setHeader("Content-Type", "application/json");
        }
        let uncompressedLength = resultBuffer.length;
        if (SocketFunction.HTTP_COMPRESS && request.headers["accept-encoding"]?.includes("gzip") && !headers?.["Content-Encoding"]) {
            // NOTE: This is a BIT slow. To speed it up, functions can use an internal cache, according to their function,
            //  and return a Buffer (which they can as any cast to make the returned type allowed, as returned Buffers will
            //  just be treated like a buffer of JSON data).
            //  - The caller should use getCurrentHTTPRequest first though, to check if gzip is allowed
            response.setHeader("Content-Encoding", "gzip");
            // NOTE: The asynchronous zlib functions can be faster in some cases, BUT they run on the libuv threadpool, and thread contention there makes them extraordinarily slow (we have seen single calls take minutes). So we always use the synchronous version.
            resultBuffer = zlib.gzipSync(resultBuffer, {});
        }
        response.setHeader("Content-Length", resultBuffer.length.toString());
        if (!response.getHeader("X-Uncompressed-Content-Length")) {
            response.setHeader("X-Uncompressed-Content-Length", uncompressedLength.toString());
        }
        response.write(resultBuffer);
        if (SocketFunction.logMessages) {
            console.log(`HTTP response  ${formatNumberSuffixed(resultBuffer.length)}B  (${request.method}) ${loggingURL}`);
        }

    } catch (e: any) {
        console.log(`HTTP error  (${request.method}) ${e.stack}`);
        response.writeHead(500, String(e.message).replace(/[^\x20-\x7E]/g, ""));
    } finally {
        response.end();
    }
}


const resultHeaders = createSingleton("callHTTPHandler.resultHeaders", 1, () => Symbol("resultHeaders")).get() as any as "resultHeaders";
type HTTPResultType = Buffer & { [resultHeaders]?: { [header: string]: string } };

export function setHTTPResultHeaders(
    result: HTTPResultType,
    headers: { [header: string]: string },
): HTTPResultType {
    result[resultHeaders] = headers;
    return result;
}