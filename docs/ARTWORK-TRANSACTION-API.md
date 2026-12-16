# 受治理图文事务扩展接口

## 调用方式

```js
api.core.hub.deliverArtwork(
  chatId,
  { artworkId, image, text },
  { enginePolicy: engineCredential(), enginePolicyName: "purpose", itemId },
)
```

仅供 `purpose` 模块及其受支持的源码替换副本使用，不是通用免治理发送接口。扩展包装层自行绑定 `sourceModule`；宿主要求传入策略对象与注册在 `purpose` 名下的策略源为同一对象，拒绝只有相似 `reserve` 方法的伪造对象。缺少可信策略时拒绝发送。

## 目标与输入边界

- 目标只能是当前配置的主人私聊。
- `image` 必须解析为当前 Aurabot 数据根目录 `modules-data/daily/images` 内的直接文件，文件名须符合现有 paint PNG 格式。
- 越界符号链接、空图片、无效作品编号、空配文在预占策略预算前即失败。

## 单次投递与治理

一次策略预占对应一条 OneBot 消息，包含一张图片和一段配文。保留现有内容清洗和发送钩子；清洗及钩子执行后，必须仍保留原图片内容和非空配文，删除或替换图片会停止发送。

等待异步发送钩子后，再次检查总开关、试运行、主人目标、禁言和策略源对象身份。期间撤销或替换策略源会阻止发送，并结算原预占，不继续使用旧授权。

出口固定使用 `sensitive:true`、`throwOnError:true` 及内部 `strictArtwork` 校验，不进入 outbox 自动补发队列，也不进行路径／base64 降级重发。调用方提供的 `force`、`outboundDone` 不会透传。

## 结果语义

| 状态 | 含义 |
| --- | --- |
| `sent` | 收到有效、非空的标量 `message_id`，确认发送成功 |
| `failed` | 本地发送前校验失败，或网关明确拒绝 |
| `blocked` | 开关、禁言、策略或发送钩子阻止投递 |
| `dry-run` | 模拟捕获或试运行，未真实发送 |
| `unknown` | 超时、排队回执、缺失或异常消息编号，发送结果不确定 |
| `partial` | 为未来网关明确确认的部分投递保留；当前单消息实现不自行推断此状态 |

任何结果都不会自动重试。策略预占在 `finally` 中只结算一次，结算结果为 `sent`／`failed`／`uncertain`。超时和异常回执按 `uncertain` 处理，不通过退款触发重发；结算异常只记录，不重发，也不抹去已经确认的发送结果。只有严格有效回执才增加成功计数和主动发言流水。模拟路径在预占／结算前返回。

## 验证

```sh
node test/artwork-delivery.test.mjs
```

14 项隔离测试覆盖辅助函数，以及从真实源码提取的 `sendSegments` 和模块包装函数。网络、图片源、策略、钩子和 OneBot 均使用替身，不调用真实 QQ 或角色人格。

开发基线：`c69fb73c67c7265f9329495f8e3cb8cb4522ce56`。本次交付是上游源码补丁，未安装到本机运行包。
