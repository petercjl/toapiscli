---
name: toapiscli
description: 使用 toapiscli 在 NAS、ToAPIs 和 AI派查找模型、生图或生成视频，支持参考素材、任务恢复和下载。
metadata:
  version: 0.3.1
---

# toapiscli

用本 Skill 自带的 CLI 完成媒体生成，交付实际渠道、模型、任务编号、成品路径和可核实的费用。

## 接入

需要 Node.js 22+、命令执行、本地文件和渠道网络访问。NAS 需能访问管理员配置的内网地址或 VPN。读取 [通用适配](adapters/generic.json)，通过本 Skill 的实际目录运行 `node <SKILL_ROOT>/.runtime/dist/cli.mjs`。下文以 `CLI` 代称该入口。

管理员配置为 schemaVersion 4，只包含启用的渠道。通过 `CLI auth import --file <配置绝对路径> --json` 导入。用户授权替换现有配置时加 `--replace`，CLI 保留备份。凭证留在包外，用 `CLI auth status --json` 检查脱敏状态。

有新任务时先运行 `CLI prepare --json`。返回 `updated` 时加载当前目录更新后的 Skill，随后执行原任务。遇到 `RECOVERY_REQUIRED` 按回执恢复安装。

## 发现和生成

1. 用 `CLI models list --json` 查看当前配置的模型和渠道。用 `--provider nas|toapis|aipaiai` 按渠道筛选，或用 `--kind image|video` 按媒体筛选。然后运行 `CLI models docs --provider <渠道> --model <模型ID> --json` 核对可用参数、素材角色和上限。
2. 生图用 `CLI image generate --provider <渠道> --model <模型ID> --prompt-file <提示词绝对路径> --out-directory <新目录> --submit --wait --json`。视频将命令替换为 `video generate`，按需传 `--duration`、`--resolution` 和 `--aspect`。省略渠道时按 NAS、AI派、ToAPIs 顺序从可执行的模型中选。用户指定的渠道和模型直接传入命令。
3. 每个 `--reference <路径>` 传一张参考图片。视频支持的首尾帧使用 `--first`、`--last`，其余素材按模型能力使用 `--video-reference` 或 `--audio-reference`。NAS 的参考图审核由网关完成。
4. 用 `CLI task get --directory <原目录> --json` 读状态，或用 `CLI task wait --directory <原目录> --json` 继续等待和下载。原目录记录渠道与业务 ID，支持时按业务 ID 恢复未知提交。出现 `SUBMISSION_UNCERTAIN` 或等待上限时保留原目录、按原任务继续，新的付费请求需用户授权。任务失败时反馈回执中的脱敏报错、任务 ID、请求 ID 和结算状态。
5. 核对成品文件与用户要求。ToAPIs 使用任务返回的结算信息，AI派金额以网页使用日志为准，NAS 用量由网关维护。
