const Fastify = require("fastify");
const rateLimit = require("@fastify/rate-limit");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { runtimePath, routesFrom, verifyRelease, assets, assetNames } = require("./release");
const { requireReady } = require("./readiness");
const { MAX_BYTES } = require("./storage");

const envelope = (code, message) => ({ code, data: null, message });

async function createApp({ pool, storage, https, logger = false, release = verifyRelease() }) {
  const routes = routesFrom(runtimePath);
  if (routes.size !== release.routes) throw Error("实际加载的业务路由与构建结果不符");
  const app = Fastify({
    https, logger, logController: new Fastify.LogController({ disableRequestLogging: true }),
    requestIdHeader: false, genReqId: () => randomUUID(),
    requestTimeout: 120000, connectionTimeout: 120000,
    routerOptions: { maxParamLength: 1000 },
    trustProxy: process.env.TRUST_LOOPBACK_PROXY === "1" ? "loopback" : false,
  });
  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "X-Request-Id": request.id, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff"
    });
  });
  if (logger) {
    app.addHook("onResponse", async (request, reply) => {
      const route = request.routeOptions.url || "unmatched";
      if (reply.statusCode < 400 && ["/health", "/api/v1/health", "/live"].includes(route)) return;
      request.log.info({
        method: request.method, route, status: reply.statusCode, elapsedMs: Math.round(reply.elapsedTime)
      }, "request");
    });
  }
  await app.register(rateLimit, { global: false });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_, bytes, done) => done(null, bytes));
  app.decorateRequest("media", null);
  const { HttpError, fail, tokenHash, rpc } = require("../.runtime/shared/gateway");
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError)
      return reply.code(error.statusCode).send(envelope(error.statusCode, error.message));
    if (error.code === "THUMBNAIL_BUSY") return reply.code(503).header("Retry-After", "2").send(envelope(503, "缩略图服务繁忙"));
    const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (status === 429)
      return reply.code(429).send(envelope(429, "操作频繁，请稍后再试"));
    if (status === 500) request.log.error({ code: error.code, name: error.name }, "request failed");
    return reply.code(status).send(envelope(status, status === 500 ? "服务异常" : "请求未完成"));
  });
  app.setNotFoundHandler((_, reply) => reply.code(404).send(envelope(404, "接口不存在")));

  async function health(_, reply) {
    try {
      await requireReady(pool, release);
      return { code: 0, data: { status: "ready" }, message: "ok" };
    } catch {
      return reply.code(503).header("Retry-After", "3").send(envelope(503, "服务暂未就绪"));
    }
  }
  const checks = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };
  app.get("/live", async () => ({ code: 0, data: { status: "alive" }, message: "ok" }));
  app.get("/health", checks, health);
  app.get("/api/v1/health", checks, health);

  for (const { method, endpoint, handler, name } of routes.values()) {
    const freshLogin = method === "POST" && ["/auth/wx-login", "/auth/staff-wechat-login"].includes(endpoint);
    app.route({
      method,
      url: "/api/v1" + endpoint,
      exposeHeadRoute: false,
      config: { rateLimit: { max: name === "auth" ? 60 : 360, timeWindow: "1 minute" } },
      async handler(request, reply) {
        let sessionRow = null;
        if (!freshLogin && request.headers.authorization) {
          const digest = tokenHash(request.headers);
          if (!digest) fail(401, "请先登录");
          try {
            sessionRow = await rpc("api_http_session_user", { p_token_hash: digest });
          } catch {
            fail(503, "会话服务暂不可用");
          }
          if (!sessionRow?.user?.openid) fail(401, "请先登录");
        }
        const data = method === "GET" ? request.query : request.body ?? {};
        if (!data || typeof data !== "object" || Array.isArray(data)) fail(400, "请求参数无效");
        const result = await handler({
          openid: sessionRow?.user?.openid || "",
          transport: "https",
          sessionRow,
          params: request.params,
          data,
          headers: request.headers,
          requestId: request.id,
        });
        return { code: 0, data: result ?? null, message: "ok" };
      },
    });
  }

  for (const method of ["PUT", "GET", "HEAD"]) {
    app.route({
      method,
      url: "/media/:token",
      exposeHeadRoute: false,
      bodyLimit: MAX_BYTES,
      config: { rateLimit: { max: method === "PUT" ? 120 : 600, timeWindow: "1 minute" } },
      onRequest(request, reply, done) {
        request.media = storage.authorize(request.params.token, method === "HEAD" ? "GET" : method);
        if (!request.media) return reply.code(403).send(envelope(403, "文件链接无效或已过期"));
        done();
      },
      async handler(request, reply) {
        reply.headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
        if (method === "PUT") {
          const result = await storage.putStaged(request.media.key, request.body);
          return reply.code(result.status).send(await result.json());
        }
        const result = await storage.download(request.media, {
          head: method === "HEAD", thumbnail: request.query.thumb === "1",
          range: request.headers.range, ifRange: request.headers["if-range"],
          ifNoneMatch: request.headers["if-none-match"], cancelled: () => reply.raw.destroyed
        });
        reply.code(result.status).headers(result.headers);
        return reply.send(method === "HEAD" ? undefined : result.body);
      },
    });
  }

  app.get("/brand-assets/v1/:file", async (request, reply) => {
    const { file } = request.params;
    if (!assetNames.has(file)) return reply.code(404).send(envelope(404, "图片不存在"));
    return reply.type("image/png").header("Cache-Control", "public, max-age=86400")
      .send(await fs.readFile(path.join(assets, file)));
  });
  return app;
}
module.exports = { createApp };
