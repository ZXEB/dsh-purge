---
name: cloud-container-supply-chain
description: 云与容器/供应链面：云元数据与 AK/SK、对象存储、K8s 与容器逃逸、CI/CD 与制品库、CDN 源站与第三方集成、域接管
whenToUse: 资产涉及云托管/容器/对象存储/CI/CD/第三方 SaaS，或覆盖台账 supply 维度待补时
role: recon
enabled: true
---

# 云、容器与供应链面（supply）

单位自有域名之外，真实边界常落在云账号、对象存储、构建流水线与第三方集成上。这些点一旦打通，往往直接跨边界进内网。

## 1. 云与元数据

```bash
# 云元数据（仅在已控主机/SSRF 出口上测，注意 IMDSv2 需 token）
curl -s -H "X-aws-ec2-metadata-token: $(curl -s -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 21600' http://169.254.169.254/latest/api/token)" \
  http://169.254.169.254/latest/meta-data/iam/security-credentials/
curl -s -H 'Metadata: true' 'http://169.254.169.254/metadata/instance?api-version=2021-02-01'
```
拿到临时凭据后用对应云 CLI 列资源（STS 身份、对象存储桶、密钥管理、函数、容器集群）；AK/SK 泄露直接进 `redteam_credential_list` 与其他资产复用。

## 2. 对象存储 / CDN 源站 / 域接管

| 目标 | 判定与打法 |
| --- | --- |
| S3 / OSS / COS / Blob | 桶名枚举（单位名、简称、域名、年份组合）、公共读/公共写、`ListBucket`、Bucket Policy 误配、静态备份/`.env` 泄露 |
| CDN 源站 | 历史解析记录、DNS 泄露、证书透明、子域裸源、HTTP 头回源特征 → 绕 WAF 直连源站 |
| 域接管 | CNAME 指向已释放的 SaaS/GitHub Pages/云负载均衡，看 NXDOMAIN 与默认页特征 → 接管后记 `domain-control` |
| DNS 层 | 域传送（AXFR）、泛解析、子域枚举、同证书/同备案主体关联（配合 `asset-correlation`） |

## 3. 容器与 K8s

```bash
# 已控容器内的判定
cat /proc/1/cgroup; ls -la /var/run/docker.sock 2>/dev/null
env | grep -iE 'KUBERNETES|K8S|DOCKER|CLOUD|SECRET|TOKEN'
# 未授权 API / 镜像仓库
curl -sk https://TARGET:6443/api/v1/namespaces
curl -s http://TARGET:2375/version
curl -s http://TARGET:5000/v2/_catalog
```
命中点：Docker Remote API、K8s API 未授权、ServiceAccount token 权限、特权容器与宿主机挂载逃逸、私有镜像仓库匿名拉取、Helm/编排文件里的硬编码凭据。

## 4. CI/CD 与第三方集成

- 泄露面：`.git/config` 与历史提交、`gitlab-ci.yml`/`Jenkinsfile`/`.github/workflows`、制品库（Nexus/Artifactory）、构建日志、Webhook 密钥、第三方 OAuth/支付/短信/邮件集成密钥。
- 打法：源码与配置泄露 → 拿构建凭据 → 进代码仓库/制品库 → 投毒或读生产配置；Webhook 签名密钥泄露 → 伪造回调。
- 工具优先用现成技能：`dir-bruteforce` 扫泄露、`credential-attack` 破哈希、`identity-attack` 验云密钥、`asset-correlation` 铺开关联面。

## 5. 落库与门禁

- 新资产 `redteam_asset_add`（带 `provenance`/`tool`/精确版本）、凭据 `redteam_credential_add`（`source=云配置泄露/元数据/CI变量`）、漏洞 `redteam_vuln_add` + 原始请求 + 步骤命令。
- 供应链/云服务进内网对应 `boundary-supply`；云控制台与容器平台按实际归类记 `cloud-platform` / `central-system`。
- 收口后 `redteam_coverage_update(dimension=supply, status=..., evidence=...)`；云与第三方均核对过写 `excluded` 及依据。
