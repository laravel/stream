import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { App, createApp, ref, watch } from "vue";
import { useJsonStream, useStream } from "../src/composables/useStream";

function withSetup<T>(composable: () => T): [T, App<Element>] {
    let result;

    const app = createApp({
        setup() {
            result = composable();
            return () => {};
        },
    });

    app.mount(document.createElement("div"));

    return [result as T, app];
}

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
        const [result] = withSetup(() => useStream(url));

        expect(result.data.value).toBe("");
        expect(result.isFetching.value).toBe(false);
        expect(result.isStreaming.value).toBe(false);
        expect(result.id).toBeDefined();
        expect(result.id).toBeTypeOf("string");
    });

    it("makes a request with initial input", async () => {
        const initialInput = { test: "data" };

        const fetching: boolean[] = [];
        const streaming: boolean[] = [];
        const data: string[] = [];

        const [result] = withSetup(() => {
            const stream = useStream(url, { initialInput });

            // Sync watchers record every transition, so a state that lasts
            // only a few milliseconds can't slip between polls.
            watch(stream.isFetching, (v) => fetching.push(v), {
                flush: "sync",
            });
            watch(stream.isStreaming, (v) => streaming.push(v), {
                flush: "sync",
            });
            watch(stream.data, (v) => data.push(v), { flush: "sync" });

            return stream;
        });

        await vi.waitFor(() => expect(streaming).toEqual([true, false]));

        expect(fetching).toEqual([true, false]);
        expect(data).toEqual(["chunk1", "chunk1chunk2"]);
        expect(result.data.value).toBe("chunk1chunk2");

        result.clearData();

        expect(result.data.value).toBe("");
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

        const [result] = withSetup(() => useStream(url));

        result.send(payload);

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(capturedBody).toEqual(payload);
        expect(result.data.value).toBe("chunk1chunk2");
    });

    it("triggers onResponse callback", async () => {
        const onResponse = vi.fn();

        const [result] = withSetup(() => useStream(url, { onResponse }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(onResponse).toHaveBeenCalled();
    });

    it("triggers onFinish callback", async () => {
        const onFinish = vi.fn();

        const [result] = withSetup(() => useStream(url, { onFinish }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(onFinish).toHaveBeenCalled();
    });

    it("triggers onBeforeSend callback", async () => {
        const onBeforeSend = vi.fn();

        const [result] = withSetup(() => useStream(url, { onBeforeSend }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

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

        const [result] = withSetup(() => useStream(url, { onBeforeSend }));

        result.send({ test: "data" });

        expect(onBeforeSend).toHaveBeenCalled();
        expect(requested).toBe(false);
    });

    it("can modify a request via onBeforeSend callback", async () => {
        const onBeforeSend = vi.fn((request) => ({
            ...request,
            body: JSON.stringify({ modified: true }),
        }));

        let capturedBody;

        server.use(
            http.post(url, async ({ request }) => {
                capturedBody = await request.json();
                return response();
            }),
        );

        const [result] = withSetup(() => useStream(url, { onBeforeSend }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(onBeforeSend).toHaveBeenCalled();
        expect(capturedBody).toEqual({ modified: true });
    });

    it("triggers onData callback with chunks", async () => {
        const onData = vi.fn();

        const [result] = withSetup(() => useStream(url, { onData }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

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

        const [result] = withSetup(() => useStream(url, { onData }));

        result.send({});

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(result.data.value).toBe(text);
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

        const [result] = withSetup(() => useStream(url, { json: true }));

        result.send({});

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(result.jsonData.value).toEqual({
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
        const [result] = withSetup(() => useStream(url, { onError, onFinish }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isFetching.value).toBe(true));
        await vi.waitFor(() => expect(result.isFetching.value).toBe(false));

        expect(onError).toHaveBeenCalledWith(new Error(errorMessage));
        expect(onFinish).toHaveBeenCalled();
        expect(result.isFetching.value).toBe(false);
        expect(result.isStreaming.value).toBe(false);
    });

    it("can cancel the stream", async () => {
        const onCancel = vi.fn();
        const [result] = withSetup(() => useStream(url, { onCancel }));

        result.send({ test: "data" });
        await vi.waitFor(() => expect(result.data.value).toBe("chunk1"));

        result.cancel();

        expect(result.isStreaming.value).toBe(false);
        expect(onCancel).toHaveBeenCalled();
    });

    it("handles CSRF token from meta tag", async () => {
        const csrfToken = "test-csrf-token";
        const metaTag = document.createElement("meta");
        metaTag.setAttribute("name", "csrf-token");
        metaTag.setAttribute("content", csrfToken);
        document.head.appendChild(metaTag);

        let capturedHeaders: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const [result] = withSetup(() => useStream(url));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        document.head.removeChild(metaTag);
        expect(capturedHeaders.get("X-CSRF-TOKEN")).toBe(csrfToken);
        expect(capturedHeaders.get("Content-Type")).toBe("application/json");
    });

    it("handles CSRF token from options", async () => {
        const csrfToken = "test-csrf-token";
        let capturedHeaders: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const [result] = withSetup(() => useStream(url, { csrfToken }));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(capturedHeaders.get("X-CSRF-TOKEN")).toBe(csrfToken);
        expect(capturedHeaders.get("Content-Type")).toBe("application/json");
    });

    it("falls back to the XSRF-TOKEN cookie when there is no meta tag", async () => {
        document.cookie = "XSRF-TOKEN=cookie%2Dtoken%3D";

        let capturedHeaders: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const [result] = withSetup(() => useStream(url));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        document.cookie = "XSRF-TOKEN=; max-age=0";

        expect(capturedHeaders.get("X-XSRF-TOKEN")).toBe("cookie-token=");
        expect(capturedHeaders.get("X-CSRF-TOKEN")).toBeNull();
    });

    it("prefers the meta tag over the XSRF-TOKEN cookie", async () => {
        document.cookie = "XSRF-TOKEN=cookie-token";

        const metaTag = document.createElement("meta");
        metaTag.setAttribute("name", "csrf-token");
        metaTag.setAttribute("content", "meta-token");
        document.head.appendChild(metaTag);

        let capturedHeaders: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const [result] = withSetup(() => useStream(url));

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        document.head.removeChild(metaTag);
        document.cookie = "XSRF-TOKEN=; max-age=0";

        expect(capturedHeaders.get("X-CSRF-TOKEN")).toBe("meta-token");
        expect(capturedHeaders.get("X-XSRF-TOKEN")).toBeNull();
    });

    it("honors a renamed XSRF cookie and header", async () => {
        document.cookie = "MY-TOKEN=renamed";

        let capturedHeaders: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const [result] = withSetup(() =>
            useStream(url, {
                xsrfCookieName: "MY-TOKEN",
                xsrfHeaderName: "X-MY-TOKEN",
            }),
        );

        result.send({ test: "data" });

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        document.cookie = "MY-TOKEN=; max-age=0";

        expect(capturedHeaders.get("X-MY-TOKEN")).toBe("renamed");
        expect(capturedHeaders.get("X-XSRF-TOKEN")).toBeNull();
    });

    it("generates unique ids for streams", () => {
        const [result1] = withSetup(() => useStream(url));
        const [result2] = withSetup(() => useStream(url));

        expect(result1.id).toBeTypeOf("string");
        expect(result2.id).toBeTypeOf("string");
        expect(result1.id).not.toBe(result2.id);
    });

    it("syncs streams with the same id", async () => {
        const id = "test-stream-id";
        const onFinish = vi.fn();
        let capturedHeaders: any;

        server.use(
            http.post(url, async ({ request }) => {
                capturedHeaders = request.headers;
                return response();
            }),
        );

        const [result1] = withSetup(() => useStream(url, { id }));
        const [result2] = withSetup(() => useStream(url, { id, onFinish }));

        result1.send({ test: "data" });

        await vi.waitFor(() => expect(result1.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result2.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result1.data.value).toBe("chunk1"));
        await vi.waitFor(() => expect(result2.data.value).toBe("chunk1"));
        await vi.waitFor(() => expect(result1.data.value).toBe("chunk1chunk2"));
        await vi.waitFor(() => expect(result2.data.value).toBe("chunk1chunk2"));
        await vi.waitFor(() => expect(result1.isStreaming.value).toBe(false));
        await vi.waitFor(() => expect(result2.isStreaming.value).toBe(false));

        expect(result1.data.value).toBe("chunk1chunk2");
        expect(result2.data.value).toBe("chunk1chunk2");

        expect(capturedHeaders.get("X-STREAM-ID")).toBe(id);

        expect(onFinish).toHaveBeenCalled();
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

        const [result] = withSetup(() => useStream(url, { json: true }));

        result.send();

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(result.data.value).toBe(JSON.stringify(jsonData));
        expect(result.jsonData.value).toEqual(jsonData);
    });

    it("handles JSON parsing errors", async () => {
        const invalidJson = "{invalid json}";
        const onError = vi.fn();

        server.use(
            http.post(url, async () => {
                await delay(50);

                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            await delay(50);
                            controller.enqueue(
                                new TextEncoder().encode(invalidJson),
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

        const [result] = withSetup(() =>
            useStream(url, { json: true, onError }),
        );

        result.send();

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(onError).toHaveBeenCalled();
        expect(result.data.value).toBe(invalidJson);
        expect(result.jsonData.value).toBeNull();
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

        const [result] = withSetup(() => useJsonStream(url));

        result.send();

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(result.data.value).toEqual(jsonData);
        expect(result.strData.value).toBe(JSON.stringify(jsonData));
    });

    it("handles JSON parsing errors (useJsonStream)", async () => {
        const invalidJson = "{invalid json}";
        const onError = vi.fn();

        server.use(
            http.post(url, async () => {
                await delay(50);

                return new HttpResponse(
                    new ReadableStream({
                        async start(controller) {
                            await delay(50);
                            controller.enqueue(
                                new TextEncoder().encode(invalidJson),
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

        const [result] = withSetup(() => useJsonStream(url, { onError }));

        result.send();

        await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
        await vi.waitFor(() => expect(result.isStreaming.value).toBe(false));

        expect(onError).toHaveBeenCalled();
        expect(result.data.value).toBeNull();
        expect(result.strData.value).toBe(invalidJson);
    });

    describe("url reactivity", () => {
        const jsonData = [
            { api: "/stream/1", data: { test: "data1", value: 123 } },
            { api: "/stream/2", data: { test: "data2", value: 456 } },
        ];

        beforeEach(() =>
            server.use(
                http.post(jsonData[0].api, async () => {
                    await delay(20);

                    return new HttpResponse(
                        new ReadableStream({
                            async start(controller) {
                                await delay(20);
                                controller.enqueue(
                                    new TextEncoder().encode(
                                        '{"test":"data1",',
                                    ),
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
                http.post(jsonData[1].api, async () => {
                    await delay(20);

                    return new HttpResponse(
                        new ReadableStream({
                            async start(controller) {
                                await delay(20);
                                controller.enqueue(
                                    new TextEncoder().encode(
                                        '{"test":"data2",',
                                    ),
                                );

                                await delay(20);
                                controller.enqueue(
                                    new TextEncoder().encode('"value":456}'),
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
            ),
        );

        it("reacts when url is a ref", async () => {
            const urlRef = ref(jsonData[0].api);

            const [result] = withSetup(() => useStream(urlRef, { json: true }));

            result.send();
            await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
            await vi.waitFor(() =>
                expect(result.isStreaming.value).toBe(false),
            );
            await vi.waitFor(() =>
                expect(result.data.value).toBe(
                    JSON.stringify(jsonData[0].data),
                ),
            );

            urlRef.value = jsonData[1].api;

            await delay(20);

            await vi.waitFor(() => expect(result.data.value).toBe(""));

            result.send();
            await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
            await vi.waitFor(() =>
                expect(result.isStreaming.value).toBe(false),
            );

            expect(result.data.value).toBe(JSON.stringify(jsonData[1].data));
        });

        it("reacts when url is a ref (useJsonStream)", async () => {
            const urlRef = ref(jsonData[0].api);

            const [result] = withSetup(() => useJsonStream(urlRef));

            result.send();
            await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
            await vi.waitFor(() =>
                expect(result.isStreaming.value).toBe(false),
            );
            await vi.waitFor(() =>
                expect(result.data.value).toEqual(jsonData[0].data),
            );

            urlRef.value = jsonData[1].api;

            await delay(20);

            await vi.waitFor(() => expect(result.data.value).toBeNull());

            result.send();
            await vi.waitFor(() => expect(result.isStreaming.value).toBe(true));
            await vi.waitFor(() =>
                expect(result.isStreaming.value).toBe(false),
            );

            expect(result.data.value).toEqual(jsonData[1].data);
        });
    });
});
