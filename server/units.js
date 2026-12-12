// 电厂机组静态定义。所有高频水压块在开服时按这里的固定公式合成。
// 六路通道：蜗壳 A/B、顶盖 A/B、尾水管 A/B。
// 特征主峰取「尾水管-A」的涡带低频主峰。

export const SAMPLE_RATE = 2048; // Hz
export const POINTS = 4096; // 每通道采点数（上千点）
export const CHANNEL_COUNT = 6;

export const CHANNELS = [
  { key: 'spiral-a', name: '蜗壳-A', short: '蜗A' },
  { key: 'spiral-b', name: '蜗壳-B', short: '蜗B' },
  { key: 'cover-a', name: '顶盖-A', short: '顶A' },
  { key: 'cover-b', name: '顶盖-B', short: '顶B' },
  { key: 'draft-a', name: '尾水管-A', short: '尾A' },
  { key: 'draft-b', name: '尾水管-B', short: '尾B' },
];

// 特征主峰来自尾水管-A（涡带压力脉动最敏感处）
export const CHARACTERISTIC_CHANNEL = 4;

// f0Hz 为涡带低频主峰（精确落在 0.5 Hz 频格上，便于标定）。
// computePasses 仅用于复现旧版「耗时偏长算谱任务」的异步竞态，
// 新版常规解谱每帧只跑 1 遍。
export const UNITS = [
  {
    id: 1,
    name: '1号机组',
    short: '1#',
    location: '左岸厂房',
    f0Hz: 6.0,
    computePasses: 150,
    seed: 0x1a2b3c4d,
    // 防汛保供禁停令初始生效
    order: { active: true, reason: '防汛保供禁停令' },
    manpower: 3,
  },
  {
    id: 2,
    name: '2号机组',
    short: '2#',
    location: '左岸厂房',
    f0Hz: 7.5,
    computePasses: 1,
    seed: 0x2b3c4d5e,
    // 邻机：无保供禁令、人力富余
    order: { active: false, reason: '' },
    manpower: 5,
  },
  {
    id: 3,
    name: '3号机组',
    short: '3#',
    location: '右岸厂房',
    f0Hz: 9.0,
    computePasses: 1,
    seed: 0x3c4d5e6f,
    order: { active: false, reason: '' },
    manpower: 3,
  },
  {
    id: 4,
    name: '4号机组',
    short: '4#',
    location: '右岸厂房',
    f0Hz: 10.5,
    computePasses: 1,
    seed: 0x4d5e6f70,
    order: { active: false, reason: '' },
    manpower: 2,
  },
  {
    id: 5,
    name: '5号机组',
    short: '5#',
    location: '地下厂房',
    f0Hz: 12.0,
    computePasses: 1,
    seed: 0x5e6f7081,
    order: { active: false, reason: '' },
    manpower: 4,
  },
  {
    id: 6,
    name: '6号机组',
    short: '6#',
    location: '地下厂房',
    f0Hz: 13.5,
    computePasses: 1,
    seed: 0x6f708192,
    order: { active: false, reason: '' },
    manpower: 1,
  },
];

export function findUnit(id) {
  return UNITS.find((u) => u.id === Number(id)) || null;
}
