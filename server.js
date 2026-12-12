#!/usr/bin/env node
'use strict';
// EmbyProxy VPS Pro v2.3.6 — 薄入口：加载固定 Node 22.23.2 编译的字节码核心
//
// 运行前修复（不修改 server.jsc）：
// 1) 回源时 X-Forwarded-Host 必须等于源站 Host，不能是反代自身域名；
// 2) 若上游仍返回指向反代自身的绝对 302，统一改写回本地节点前缀，避免
//    /前缀/https%3A%2F%2F反代域名... 的自请求循环。
const http = require('http');

function rewriteSelfLocation(value, req) {
    if (typeof value !== 'string' || !value || !req || !req.headers) return value;
    try {
        const publicHost = req.headers.host;
        if (!publicHost) return value;
        const publicProto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
        const selfOrigin = `${publicProto}://${publicHost}`;
        const resolved = new URL(value, selfOrigin);
        if (resolved.host !== publicHost) return value;

        const firstSegment = String(req.url || '/').split('?')[0].split('/')[1] || '';
        const prefix = firstSegment ? `/${firstSegment}` : '';
        let localPath = resolved.pathname + resolved.search + resolved.hash;

        // 兼容已经生成的自指坏链：/前缀/https%3A%2F%2F反代域名/...
        if (prefix && localPath.startsWith(prefix + '/')) {
            const rest = localPath.slice(prefix.length);
            if (/^\/https?%3A/i.test(rest)) {
                try {
                    const inner = new URL(decodeURIComponent(rest.slice(1)));
                    if (inner.host === publicHost) {
                        return `${selfOrigin}${prefix}${inner.pathname}${inner.search}${inner.hash}`;
                    }
                } catch (e) {}
            }
            return value;
        }
        return `${selfOrigin}${prefix}${localPath}`;
    } catch (e) {
        return value;
    }
}

(function installHeaderFix() {
    if (typeof Headers === 'function') {
        const originalSet = Headers.prototype.set;
        Headers.prototype.set = function (name, value) {
            const key = String(name).toLowerCase();
            if (key === 'x-forwarded-host') {
                // 代理代码会先设置 Host=源站，再设置 X-Forwarded-Host；
                // 这里直接复用它，避免把反代域名传给源站。
                const upstreamHost = this.get('host');
                if (upstreamHost) value = upstreamHost;
            }
            return originalSet.call(this, name, value);
        };
    }

    const originalFetch = globalThis.fetch;
    if (typeof originalFetch === 'function') {
        globalThis.fetch = function (input, init) {
            if (init && init.headers) {
                try {
                    const h = new Headers(init.headers);
                    const upstreamHost = h.get('host');
                    if (upstreamHost) h.set('x-forwarded-host', upstreamHost);
                    init = Object.assign({}, init, { headers: h });
                } catch (e) {}
            }
            return originalFetch.call(this, input, init);
        };
    }

    const originalWriteHead = http.ServerResponse.prototype.writeHead;
    http.ServerResponse.prototype.writeHead = function (statusCode, reasonOrHeaders, maybeHeaders) {
        const headers = typeof reasonOrHeaders === 'string' ? maybeHeaders : reasonOrHeaders;
        if (headers && statusCode >= 300 && statusCode < 400) {
            for (const key of Object.keys(headers)) {
                if (key.toLowerCase() === 'location') headers[key] = rewriteSelfLocation(headers[key], this.req);
            }
        }
        return originalWriteHead.apply(this, arguments);
    };

    const originalSetHeader = http.ServerResponse.prototype.setHeader;
    http.ServerResponse.prototype.setHeader = function (name, value) {
        if (String(name).toLowerCase() === 'location') value = rewriteSelfLocation(value, this.req);
        return originalSetHeader.call(this, name, value);
    };
})();

require('bytenode');
require('./server.jsc');
