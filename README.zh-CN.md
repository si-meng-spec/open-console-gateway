[English](README.md)

# Open Console Gateway

> **独立 fork 声明。** 本仓库由 [si-meng-spec/open-console-gateway](https://github.com/si-meng-spec/open-console-gateway) 独立维护，
> 由已归档的原项目 [klarkxy/open-console-gateway](https://github.com/klarkxy/open-console-gateway)。
> 它不是原项目，与原项目及作者没有隶属或背书关系。下文指向原项目下载、架构图展厅、issue、贡献者和社区的链接均仅作历史参考。
>
> **纯 vibe coding 开发。** 本 fork 是一个纯 vibe coding 项目：通过自然语言提示交由 AI 编码代理修改代码和文档，再做快速审查与迭代，而非正式的产品或发布流程。请预期粗糙之处和破坏性变更；生产使用前请自行审查代码并验证构建。

**把你的 AI 订阅和 API，接到一起。**

多家服务商的账号集中管理，接入你常用的桌面应用和编程工具。
运行在自己的机器上，账号、用量、请求记录，一个面板就能看清。

**[上游版本下载（v2.11.0）](https://github.com/klarkxy/open-console-gateway/releases/latest)** ·
[安装上手](docs/user/install.zh-CN.md) · [Docker 部署](docs/user/docker.zh-CN.md) ·
[用户指南](docs/USER.zh-CN.md)

Windows · macOS · Linux · Docker

![Open Console Gateway 主页：接入中心、账号状态与每日用量](assets/dashboard-home.png)

<p align="center">
  <a href="https://github.com/klarkxy/open-console-gateway">
    <img src="assets/star.webp" alt="看板娘：来个 Star 吧！" width="300" />
  </a>
</p>

## 能帮你做什么

- **账号放在一起管。** 多家的订阅账号、自己接入的 API 服务，都能在同一个面板里管理。
- **常用工具，共用一个入口。** 兼容的聊天应用和编程工具都能接入，用你自己的 Key 管理访问。
- **先用哪个，你来决定。** 拖动账号就能调整优先级；遇到账号限流时，可以转到其他支持该模型的可用账号。
- **用量花在哪，看得见。** 查看已观测的用量、余额和请求记录，找到出错的请求，也知道哪些账号在忙。

支持 OpenCode Go、Zen Free、Kimi Code CN、MiniMax CN Token Plan、Command Code GOAT，
也能添加兼容的 API 服务。[了解供应商支持](docs/user/providers.zh-CN.md)。

## 三步开始

1. **下载并启动。** 管理面板会在浏览器里打开。
2. **添加账号。** 选择供应商，按需填入账号凭据。
3. **接上常用工具。** 从接入中心复制地址和 **Key**，填到应用里，发出第一条消息。

[连接第一个客户端](docs/user/first-client.zh-CN.md) ·
[手动配置客户端](docs/user/add-application.zh-CN.md) ·
[用 Docker 运行](docs/user/docker.zh-CN.md)

## 一起把它变得更好用

日常使用看[用户指南](docs/USER.zh-CN.md)。想了解原项目，可以查看[上游架构图展厅](https://klarkxy.github.io/open-console-gateway/)和已归档的[历史 issue](https://github.com/klarkxy/open-console-gateway/issues)。
想参与本 fork，请从[维护者指南](docs/MAINTAINER.zh-CN.md)开始；本 fork 暂未启用 GitHub Issues。

上游社区：QQ 交流群 **1104321231**。如果原项目对你有帮助，也欢迎到上游仓库给看板娘投喂一颗 Star。

<details>
<summary>展开 QQ 群二维码</summary>

<p align="center">
  <img src="assets/qq-group.png" alt="Open Console Gateway QQ 群二维码" width="280" />
</p>

</details>

感谢原项目的每一位[贡献者](docs/CONTRIBUTORS.md)。[许可证](LICENSE)。

## 上游 Star 历史

<a href="https://www.star-history.com/?type=date&repos=klarkxy%2Fopen-console-gateway">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=klarkxy/open-console-gateway&type=date&theme=dark&legend=top-left&sealed_token=oIYrocSP1u8BIlRFlVg34QKt9W7GAzchQqPbmV-cwy6F84-IJx1RTsYIEG0UYpaFcFPiCY24bdJgYhkONvQgjsIQzgRLf_YXiP7W9BzlHU9rMGGb68O2Tg" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=klarkxy/open-console-gateway&type=date&legend=top-left&sealed_token=oIYrocSP1u8BIlRFlVg34QKt9W7GAzchQqPbmV-cwy6F84-IJx1RTsYIEG0UYpaFcFPiCY24bdJgYhkONvQgjsIQzgRLf_YXiP7W9BzlHU9rMGGb68O2Tg" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=klarkxy/open-console-gateway&type=date&legend=top-left&sealed_token=oIYrocSP1u8BIlRFlVg34QKt9W7GAzchQqPbmV-cwy6F84-IJx1RTsYIEG0UYpaFcFPiCY24bdJgYhkONvQgjsIQzgRLf_YXiP7W9BzlHU9rMGGb68O2Tg" />
 </picture>
</a>
