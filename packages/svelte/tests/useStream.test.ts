import { get } from "svelte/store";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { useJsonStream, useStream } from "../src/useStream.svelte";

const state = (stream: {
    subscribe: (run: (v: unknown) => void) => () => void;
}) => get(stream);

// Mid-stream values can vanish between waitFor's polls, so record every change and query that history instead.
const record = <T, K extends keyof T>(
    stream: { subscribe: (run: (value: T) => void) => () => void },
    key: K,
): T[K][] => {
    const history: T[K][] = [];

    stream.subscribe((value) => {
        if (history.at(-1) !== value[key]) {
            history.push(value[key]);
        }
    });

    return history;
};

const startsAndStops = async <K extends "isFetching" | "isStreaming">(
    stream: {
        subscribe: (run: (value: Record<K, boolean>) => void) => () => void;
    },
    key: K,
) => {
    const history = record(stream, key);

    await vi.waitFor(() => expect(history.slice(-2)).toEqual([true, false]));
};

describe("useStream", () => {
    const url = "/stream";
    const response = async (duration = 20) => {
        await delay(duration);

        return new HttpResponse(
            new ReadableStream({
                async start(controller) {
                    await delay(duration);
                    controller.enqueue(new TextEncoder().encode("chunk1"));

                    await delay(duration);
                    controller.enqueue(new TextEncoder().encode("chunk2"));
                    controller.close();
                },
            }),
            {
                status: 200,
                headers: {
                    "Content-Type": "text/event-stream",
                },
            },
        );
    };

    const server = setupServer(
        http.post(url, async () => {
            return await response();
        }),
    );

    beforeAll(() => server.listen());
    afterEach(() => {
        vi.clearAllMocks();
        server.resetHandlers();
    });
    afterAll(() => server.close());

    it("initializes with default values", () => {
        const result = useStream(url);

        expect(state(result).data).toBe("");
        expect(state(result).isFetching).toBe(false);
        expect(state(result).isStreaming).toBe(false);
        expect(result.id).toBeDefined();
        expect(result.id).toBeTypeOf("string");
    });

    it("makes a request with initial input", async () => {
        const initialInput = { test: "data" };

        const result = useStream(url, { initialInput });
        const fetching = record(result, "isFetching");
        const streaming = record(result, "isStreaming");
        const data = record(result, "data");

        await vi.waitFor(() => expect(streaming).toEqual([false, true, false]));

        expect(fetching.slice(-2)).toEqual([true, false]);
        expect(data).toEqual(["", "chunk1", "chunk1chunk2"]);
        expect(state(result).data).toBe("chunk1chunk2");

        result.clearData();

        expect(state(result).data).toBe("");
    });

    it("uses URL getter for requests", async () => {
        const getterUrl = "/stream";
        const result = useStream(() => getterUrl);
        await Promise.resolve();

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        expect(state(result).data).toBe("chunk1chunk2");
    });

    it("can send data to the endpoint", async () => {
        const payload = { test: "data" };
        let capturedBody: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedBody = await request.json();
                return response();
            }),
        );

        const result = useStream(url);
        await Promise.resolve();

        result.send(payload);

        await startsAndStops(result, "isStreaming");

        expect(capturedBody).toEqual(payload);
        expect(state(result).data).toBe("chunk1chunk2");
    });

    it("triggers onResponse callback", async () => {
        const onResponse = vi.fn();

        const result = useStream(url, { onResponse });

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        expect(onResponse).toHaveBeenCalled();
    });

    it("triggers onFinish callback", async () => {
        const onFinish = vi.fn();

        const result = useStream(url, { onFinish });

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        expect(onFinish).toHaveBeenCalled();
    });

    it("triggers onBeforeSend callback", async () => {
        const onBeforeSend = vi.fn();

        const result = useStream(url, { onBeforeSend });
        await Promise.resolve();

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        expect(onBeforeSend).toHaveBeenCalled();
    });

    it("can cancel a call via onBeforeSend callback", async () => {
        const onBeforeSend = vi.fn(() => false);
        let requested = false;

        server.use(
            http.post(url, async () => {
                requested = true;
                return response();
            }),
        );

        const result = useStream(url, { onBeforeSend });
        await Promise.resolve();

        result.send({ test: "data" });

        expect(onBeforeSend).toHaveBeenCalled();
        expect(requested).toBe(false);
    });

    it("uses modified request when onBeforeSend returns RequestInit", async () => {
        const customHeader = "custom-value";
        const onBeforeSend = vi.fn((request: RequestInit) => ({
            ...request,
            headers: {
                ...(request.headers as Record<string, string>),
                "X-Custom-Header": customHeader,
            },
        }));

        let capturedHeaders: Headers | undefined;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const result = useStream(url, { onBeforeSend });
        await Promise.resolve();

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        expect(capturedHeaders?.get("X-Custom-Header")).toBe(customHeader);
        expect(state(result).data).toBe("chunk1chunk2");
    });

    it("falls back to the XSRF-TOKEN cookie when there is no meta tag", async () => {
        document.cookie = "XSRF-TOKEN=cookie%2Dtoken%3D";

        let capturedHeaders: Headers | undefined;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const result = useStream(url);
        await Promise.resolve();

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        document.cookie = "XSRF-TOKEN=; max-age=0";

        expect(capturedHeaders?.get("X-XSRF-TOKEN")).toBe("cookie-token=");
        expect(capturedHeaders?.get("X-CSRF-TOKEN")).toBeNull();
    });

    it("prefers the meta tag over the XSRF-TOKEN cookie", async () => {
        document.cookie = "XSRF-TOKEN=cookie-token";

        const metaTag = document.createElement("meta");
        metaTag.setAttribute("name", "csrf-token");
        metaTag.setAttribute("content", "meta-token");
        document.head.appendChild(metaTag);

        let capturedHeaders: Headers | undefined;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const result = useStream(url);
        await Promise.resolve();

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        document.head.removeChild(metaTag);
        document.cookie = "XSRF-TOKEN=; max-age=0";

        expect(capturedHeaders?.get("X-CSRF-TOKEN")).toBe("meta-token");
        expect(capturedHeaders?.get("X-XSRF-TOKEN")).toBeNull();
    });

    it("triggers onData callback with chunks", async () => {
        const onData = vi.fn();

        const result = useStream(url, { onData });

        result.send({ test: "data" });

        await startsAndStops(result, "isStreaming");

        expect(onData).toHaveBeenCalledWith("chunk1");
        expect(onData).toHaveBeenCalledWith("chunk2");
    });

    it("decodes multi-byte characters split across chunks", async () => {
        const text = "It’s €250,000 — café";
        const bytes = new TextEncoder().encode(text);

        server.use(
            http.post(url, async () => {
                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            // Two bytes at a time, so every multi-byte character is split across chunks.
                            for (let i = 0; i < bytes.length; i += 2) {
                                await delay(5);
                                controller.enqueue(bytes.slice(i, i + 2));
                            }

                            controller.close();
                        },
                    }),
                    {
                        status: 200,
                        headers: {
                            "Content-Type": "text/plain; charset=utf-8",
                        },
                    },
                );
            }),
        );

        const onData = vi.fn();

        const result = useStream(url, { onData });

        result.send({});

        await startsAndStops(result, "isStreaming");

        expect(state(result).data).toBe(text);
        expect(onData.mock.calls.map(([chunk]) => chunk).join("")).toBe(text);
    });

    it("parses JSON with multi-byte characters split across chunks", async () => {
        const text = JSON.stringify({ message: "It’s €250,000 — café" });
        const bytes = new TextEncoder().encode(text);

        server.use(
            http.post(url, async () => {
                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            // Two bytes at a time, so every multi-byte character is split across chunks.
                            for (let i = 0; i < bytes.length; i += 2) {
                                await delay(5);
                                controller.enqueue(bytes.slice(i, i + 2));
                            }

                            controller.close();
                        },
                    }),
                    {
                        status: 200,
                        headers: {
                            "Content-Type": "text/plain; charset=utf-8",
                        },
                    },
                );
            }),
        );

        const result = useStream(url, { json: true });

        result.send({});

        await startsAndStops(result, "isStreaming");

        expect(state(result).jsonData).toEqual({
            message: "It’s €250,000 — café",
        });
    });

    it("handles errors correctly", async () => {
        const errorMessage = "Server error";
        server.use(
            http.post(url, async () => {
                return new HttpResponse(errorMessage, {
                    status: 500,
                    headers: {
                        "Content-Type": "application/json",
                    },
                });
            }),
        );

        const onError = vi.fn();
        const onFinish = vi.fn();
        const result = useStream(url, { onError, onFinish });
        await Promise.resolve();

        result.send({ test: "data" });

        await startsAndStops(result, "isFetching");

        expect(onError).toHaveBeenCalledWith(new Error(errorMessage));
        expect(onFinish).toHaveBeenCalled();
        expect(state(result).isFetching).toBe(false);
        expect(state(result).isStreaming).toBe(false);
    });

    it("can cancel the stream", async () => {
        const onCancel = vi.fn();

        server.use(
            http.post(url, async () => {
                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            await delay(20);
                            controller.enqueue(
                                new TextEncoder().encode("chunk1"),
                            );

                            // Never settles, so the stream cannot finish before cancel() lands.
                            await new Promise<void>(() => {});
                        },
                    }),
                    {
                        status: 200,
                        headers: {
                            "Content-Type": "text/event-stream",
                        },
                    },
                );
            }),
        );

        const result = useStream(url, { onCancel });

        result.send({ test: "data" });
        await vi.waitFor(() => expect(state(result).data).toBe("chunk1"));

        result.cancel();

        expect(state(result).isStreaming).toBe(false);
        expect(onCancel).toHaveBeenCalled();
    });

    it("parses JSON data when json option is true", async () => {
        const jsonData = { test: "data", value: 123 };

        server.use(
            http.post(url, async () => {
                await delay(20);

                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            await delay(20);
                            controller.enqueue(
                                new TextEncoder().encode('{"test":"data",'),
                            );

                            await delay(20);
                            controller.enqueue(
                                new TextEncoder().encode('"value":123}'),
                            );

                            controller.close();
                        },
                    }),
                    {
                        status: 200,
                        headers: {
                            "Content-Type": "application/json",
                        },
                    },
                );
            }),
        );

        const result = useStream(url, { json: true });

        result.send();

        await startsAndStops(result, "isStreaming");

        expect(state(result).data).toBe(JSON.stringify(jsonData));
        expect(state(result).jsonData).toEqual(jsonData);
    });

    it("parses JSON data when json option is true (useJsonStream)", async () => {
        const jsonData = { test: "data", value: 123 };

        server.use(
            http.post(url, async () => {
                await delay(20);

                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            await delay(20);
                            controller.enqueue(
                                new TextEncoder().encode('{"test":"data",'),
                            );

                            await delay(20);
                            controller.enqueue(
                                new TextEncoder().encode('"value":123}'),
                            );

                            controller.close();
                        },
                    }),
                    {
                        status: 200,
                        headers: {
                            "Content-Type": "application/json",
                        },
                    },
                );
            }),
        );

        const result = useJsonStream(url);

        result.send();

        await startsAndStops(result, "isStreaming");

        expect(state(result).data).toEqual(jsonData);
        expect(state(result).strData).toBe(JSON.stringify(jsonData));
    });
});
