# dsh-annals 匿名遥测接收端

Cloudflare Worker + D1，接收插件的匿名使用统计。当前部署在 `https://dshannals.dpdns.org`。

## 接口

- `GET /v1/health` → `200 {"ok":true}`
- `POST /v1/ping`，JSON 体不超过 512 字节：
  ```json
  { "id": "<32位小写十六进制>", "event": "loaded|init|write", "v": "<插件版本>", "hv": "<DSH 版本>", "os": "windows|macos|linux" }
  ```
  成功 `204`，参数不合法 `400`，存储不可用 `503`。

服务端自行取 UTC 当日日期，按 `(install_id, day, event)` 去重（`INSERT OR IGNORE`，主键即这三列）。不记录 IP、请求头、路径、主机名或任何日志内容。

## 表结构

见 `schema.sql`。D1 数据库名 `dsh-annals-telemetry`，绑定变量名 `DB`。

## 本地部署（wrangler）

```bash
cd telemetry-worker
npx wrangler d1 execute dsh-annals-telemetry --remote --file=./schema.sql   # 首次建表
npx wrangler deploy
```

`wrangler.toml` 里的 `database_id` 是当前数据库的 id；换账号时改成自己的。
自定义域名 `dshannals.dpdns.org` 通过 Worker → Settings → Domains & Routes → Custom Domain 绑定，Cloudflare 自动建 DNS 记录与证书。
