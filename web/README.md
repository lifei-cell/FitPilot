# FitPilot Web

React + TypeScript + Vite 用户端，统一通过 `/api/v1` 访问 FitPilot 后端。

```bash
npm ci
npm run dev
```

- 本地开发地址：`http://localhost:4173`
- 生产构建：`npm run build`
- 统一质量门禁：`npm run quality`
- ESLint：`npm run lint`
- TypeScript：`npm run typecheck`
- Vitest / RTL / MSW：`npm run test:coverage`
- Playwright：`npm run test:e2e`
- Compose 入口：`http://localhost:4173`
- Kubernetes 入口：`https://fitpilot.example.com`

生产镜像使用非 root Nginx，`/api` 反向代理后端，其余路径支持 SPA 回退。

## 源码布局

- `src/pages/` 组合页面；`src/features/agent|exercise|plan|workout/` 保存各功能的组件、状态与单元测试。
- `src/features/agent/storage/` 保存会话与待确认操作的浏览器缓存。
- `src/api/` 维护客户端和类型；`src/auth/` 维护共享身份上下文；`src/components/` 放通用组件。
- `src/test/` 放测试辅助，`e2e/` 和 `e2e-offline/` 分别验证在线与离线场景。

完整目录规则见[项目结构](../docs/project-structure.md)。

## 动作媒体来源

- [Exercise data by RepDB (repdb.co)](https://repdb.co/) 提供 48 张示意图。[原始素材与许可](https://github.com/RepDB/exercise-dataset/tree/f12da458a90f353a86c953f204304d5a8bd98275)
- Open Exercise Art / Alex Mollard 提供肩关节绕环和脚踝背屈的原始 PNG，未经修改。[原始素材](https://github.com/AlexMollard/Open-Exercise-Art/tree/0f11ea4680746970e58b83448cdcdb64e4fc2793) · [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)
- 教学视频按动作匹配哔哩哔哩原始页面和分 P，播放使用[哔哩哔哩官方外链播放器](https://player.bilibili.com/)。

## Android 调试包

Android 工程在 `android/`。安装仓库要求的 Node.js、JDK 21 和 Android SDK 36，并配置 `JAVA_HOME`、`ANDROID_HOME`。在 `web/` 下构建 APK。

```powershell
npm ci
npm run android:sync
cd android
.\gradlew.bat :app:assembleDebug
```

打开手机的 USB 调试并授权电脑。启动仓库的本地 Compose，确认电脑上的 `127.0.0.1:4173` 能访问 FitPilot，再建立 USB 转发并安装 APK。

```powershell
adb reverse tcp:4173 tcp:4173
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

调试包通过 USB 转发访问本地服务。也可以在构建前将 `FITPILOT_ANDROID_API_ORIGIN` 设为手机可访问的 HTTPS 源地址。发布版构建必填该地址，后端需启用安全刷新 Cookie。Android 使用原生 HTTP 客户端和 Keystore 加密的会话，Web 继续使用同源 Cookie。

测试时先联网登录并开始一场训练。断开后端连接后记录一组，强制停止 App，再重新打开并从「开始训练」进入该场训练，确认仍有一组待同步。恢复连接后确认记录补传一次，且训练可以完成。
