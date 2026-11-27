# toapiscli

从一个 CLI 使用 NAS、ToAPIs 和 AI派生成图片或视频。模型和素材能力由所选渠道和员工 Key 决定。安装包包含独立运行时与配套 Skill，需要 Node.js 22+ 和渠道网络访问。

把管理员提供的渠道配置文件作为附件交给当前 Agent，然后发送：

> 安装 @petercjl/toapiscli，使用所附管理员配置文件。

更新时发送：

> 更新 @petercjl/toapiscli，使用所附管理员配置文件。

## 使用

> 用 toapiscli 查一下 NAS、ToAPIs 和 AI派现在可用的生图和视频模型。

> 用 toapiscli 的 NAS 渠道和 gpt-image-2.5-sunburst 生成一张图片，参考所附素材。

> 用 toapiscli 的 NAS 渠道和 Seedance 2.5，把所附人像做成 4 秒视频，让人物自然眨眼、微笑。

> 用 toapiscli 继续查询并下载这个任务目录中的视频。

模型的参考素材上限以逐模型详情为准。媒体文件与任务回执保存在生成时选择的目录，称为任务目录。渠道凭证保存在用户受保护的配置目录。查看配置、安装和更新的操作合同，可读 [安装说明](INSTALL.md) 和 [更新说明](UPDATE.md)。
