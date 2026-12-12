# 水压脉动解谱工作台 · 停机复核后端

水力发电厂集控室本地单机自启工具：面向多台混流式水轮机，在后台计算线程持续完成
**六轨（蜗壳 / 顶盖 / 尾水管 ×2）上千采点高频水压块**的加窗频域求解与主峰标定；
前台在满载解谱与疾速连切机组期间保持跟手不滞，停稳后谱图与特征主峰频率**严格归属
最后选中的机组**。另附停机复核后端。

## 运行

```bash
npm install            # 安装依赖（仅 playwright，用于质检）
npm start              # 启动工作台 → http://localhost:4173
PORT=8080 npm start    # 指定端口
```

首屏只加载总览外壳；解谱线程 `spectrum-worker.js` 与波形绘图包 `chart.js`
在点开单机解谱页后**懒加载**。

## 质检（三路）

```bash
npm test               # 串行跑完三路
npm run test:backend   # 质检二路：停机复核后端（纯 HTTP）
npm run test:browser   # 质检一路：真实浏览器复现 + 修复验证
npm run test:perf      # 质检三路：首屏与性能
```

> 无 root / 缺系统库环境下，质检会用 `test/browser-launcher.mjs` 注入本地解压的
> Chromium 依赖库路径（`CHROME_LIB_PATH` 可覆盖）。首次需
> `npx playwright install chromium`。

## 目录

| 路径 | 职责 |
| --- | --- |
| `server/units.js` | 机组静态定义 + 信号合成参数（固定公式、可复现） |
| `server/signal.js` | 开服当场合成六通道高频水压块；生成精简展示拷贝 |
| `server/index.js` | 零依赖 HTTP 服务：静态托管 + 信号二进制直传 + 复核 API |
| `server/stopreview.js` | 停机复核后端（乐观锁、禁停令、人力、深冻结归档） |
| `public/spectrum-core.js` | 频域核心（Hann 窗 → Welch → 单边幅度谱 → 主峰抛物线插值），前后端与 Worker 共用 |
| `public/spectrum-worker.js` | 解谱线程（两套搬运：所有权移交 / 深拷贝保留） |
| `public/chart.js` | 波形绘图包（懒加载；六轨叠绘 + 逐格指针检索） |
| `public/app.js` | 界面编排：单调序号 + 代次防护、懒加载、点击延迟度量 |
| `test/` | 三路质检与辅助 |

## 两处旧痼疾与改版

**① 渲染主线同步算谱 → 面板卡死。**
旧版把六路频域运算硬放在渲染主线。改版将解谱移入 Worker；前台不再执行整块频域运算。
质检一路在真实浏览器中先复现同步长任务造成的帧间隔冻结（>40ms），再证改版后点击
响应九十分位 <15ms。

**② 后台滞后旧算覆盖当前机组。**
多线程下，上一台耗时偏长的算谱任务会迟到；若无防护，迟到结果会盖掉当前机组。
改版给每趟任务编排**单调序号**并绑定**选择代次**：

```
落屏条件 = 结果属于当前选中机组 ∧ 代次为最新 ∧ 序号不早于已应用序号
```

不满足者一律丢弃（计入 `droppedStale`），绝不落屏。质检一路对比旧版（回盖违规≥1）
与新版（回盖违规=0，迟到旧算被丢弃）。

## 两套合规搬运

- **所有权移交（transfer，默认）**：底层 `ArrayBuffer` 随 `postMessage` 转移，零整块
  复制、峰值最低；转手后原缓冲作废（`byteLength === 0`）。前台查点改用主线程预留的
  精简展示拷贝（降采样 Float32，512 点/通道）。
- **深拷贝保留（clone）**：结构化复制回传，界面端保留不可变原始序列，多路叠绘与逐格
  指针检索最便利；代价是复制耗时与双份内存。可在单机页顶部开关切换。

质检一路对两者分别校验主峰正确、查点可用、以及各自的搬运语义（transfer 后主线程
`rawMainBytes === 0`；clone 后持有原始序列）。

## 停机复核后端

- 凭**监测簿代次**（`revision`）乐观锁提交；过期底表 → `STALE_BASE_REVISION`。
- **防汛保供禁停令**生效 → `FLOOD_CONTROL_HOLD`。
- **检修班组人力耗尽** → `MANPOWER_EXHAUSTED`。
- 隔壁无禁令且人力富余的机组照常立项；换版后可凭新代次再签。
- 归入档案的既往单据 `Object.freeze` 深冻结，永远不可修改。

主要接口：

```
GET  /api/units
GET  /api/units/:id/signal        # 展示拷贝 + 元数据
GET  /api/units/:id/raw           # 原始高频水压块（二进制直传，供零拷贝移交）
GET  /api/units/:id/review        # 复核状态（禁停令/人力/代次）
POST /api/units/:id/review/bump   # 监测簿换版
POST /api/units/:id/review/submit # 提交复核票（带 baseRevision）
GET  /api/units/:id/review/archive# 归档簿
POST /api/units/:id/review/manpower  # QA：调整人力
POST /api/units/:id/review/order     # QA：开关禁停令
```

## 性能门槛（由质检三路断言）

- 首屏传载 ≤ 116 KB（实测约 28 KB）；
- 连换机组八趟后堆内存增量 ≤ 11 MB（实测 <1 MB）；
- 满载解谱下点击响应九十分位 < 15 ms（实测 <1 ms）。
