import { tr } from '../../shared/lib/i18n';
import type { StatusLine } from './background-status';
import type { SystemInfo } from './system';

export type StatusHelpId =
  | StatusLine['id']
  | 'recording'
  | 'auto-recording'
  | 'recording-start'
  | 'recording-reconnect'
  | 'archive-health'
  | 'disk-check';

type Setting = 'pollMs' | 'retentionDays' | 'minFreeBytes';
const entries: Record<StatusHelpId, { description: string; setting?: Setting }> = {
  recording: {
    description:
      '已写入首个分片且仍在录制的主播数。切换标签页或关闭监控墙后录制继续，磁盘空间不足时暂停。',
    setting: 'minFreeBytes',
  },
  'auto-recording': {
    description:
      '统计已开启自动录制的主播。点击主播序号可单独调整，也可在设置中使用「全部主播录制」。',
  },
  'recording-start': {
    description: '正在确认公开状态或接入直播源的主播数。首个分片写入后计入「录制中」。',
  },
  'recording-reconnect': {
    description:
      '统计正在等待重连的录制。自动录制开启且主播仍可录制时，系统会在等待期结束后再拉流。',
  },
  'site-access': {
    description: '根据访问结果检查账户绑定域名是否可用。更换域名时，在账户面板断开并重新连接。',
  },
  'account-list': {
    description:
      '用已导入的 Cookies 更新关注清单和账户资料，暂时缺席的主播会保留到核实后。会话失效时，在账户面板更新 Cookies。',
    setting: 'pollMs',
  },
  'capture-status': {
    description: '匿名查询主播的公开状态，更新在线分组和状态时间线。',
    setting: 'pollMs',
  },
  'archive-reasons': {
    description: '随统一心跳分批核验归档原因，优先检查未核验的主播。站点限制访问时会推迟重试。',
    setting: 'pollMs',
  },
  'cover-sync': {
    description: '浏览器请求封面时才检查图片版本。可见直播预览按需刷新，下载失败时保留已有图片。',
  },
  'avatar-sync': {
    description:
      '打开需要主播头像的界面时才检查并下载。已有图片可继续显示，后续请求会按退避间隔重试。',
  },
  'client-sync': {
    description: '通过 SSE 通知浏览器更新列表、时间线和状态。重连后刷新当前视图。',
    setting: 'pollMs',
  },
  'public-status-evidence': {
    description:
      '复核可疑的主播状态变化。确认后把转换时间记在首次有效观测处，查询失败时保留原有观测。',
    setting: 'pollMs',
  },
  snapshots: {
    description: '后台从每个录像单元选取可解码画面并保存 JPEG。新录像落盘后入队，重启后继续处理。',
  },
  deletion: {
    description:
      '执行已确认的录像删除任务，先更新可见范围，再分批回收文件。刷新页面或重启后可以继续。',
  },
  'snapshot-maintenance': {
    description: '定期分批校验已有截图、补做缺失项并回收临时文件。读取或写入失败会安排重试。',
  },
  'archive-index': {
    description:
      '为录像分片整理单元索引，供时间线、截图和回放定位使用。需要补建的历史索引在后台处理。',
  },
  'timeline-index-migration': {
    description:
      '升级后自动按主播迁移时间线摘要，优先处理正在查看的时段。关闭面板后迁移继续，打开面板才读取详细进度。',
  },
  'favorite-materialization': {
    description: '将已保存的收藏操作分批写入媒体库索引，供收藏列表和保留期清理使用。',
  },
  'archive-health': {
    description: '检查归档索引能否读取。确认归档工作进程故障、且存储允许时，服务会尝试恢复。',
    setting: 'pollMs',
  },
  'disk-check': {
    description: '显示媒体盘容量，并检查数据和媒体目录能否写入。低于阈值时暂停录制，恢复后继续。',
    setting: 'minFreeBytes',
  },
  retention: {
    description: '按录像保留天数清理过期媒体，收藏的录像受保护。设为 0 天可永久保留。',
    setting: 'retentionDays',
  },
  'empty-day-cleanup': {
    description:
      '启动后补扫，在本地午夜过一分钟及每小时检查全库无录像的历史日期。当天数据始终保留。',
  },
  'integrity-scan': {
    description: '按计划分批读取归档文件，核验文件与索引记录是否一致。出现错误时可按需重试。',
  },
  'library-checkpoint': {
    description: '按媒体库变更和时间条件保存一致快照。重建索引时会用到该快照和后续日志。',
  },
  'orphan-sweep': {
    description: '在恢复时分批核对媒体文件，将索引中没有登记的文件隔离，便于后续核查。',
  },
  'run-heartbeat': {
    description: '记录服务的最后运行时间，重启后用于识别上次是否异常退出。',
    setting: 'pollMs',
  },
};

export function statusHelpFor(system: SystemInfo | null) {
  const settings = system?.settings;
  const pollMs = settings?.pollMs ?? system?.capture?.pollMs;
  const parameters = {
    pollMs: pollMs == null ? undefined : tr('统一同步间隔 {{v0}} 秒', { v0: pollMs / 1000 }),
    retentionDays: settings
      ? tr('录像保留天数 {{v0}} 天', { v0: settings.retentionDays })
      : undefined,
    minFreeBytes: settings
      ? tr('最低剩余空间 {{v0}} GiB', { v0: settings.minFreeBytes / 1024 ** 3 })
      : undefined,
  };
  return (id: StatusHelpId) => {
    const { description, setting } = entries[id];
    return { description: tr(description), parameter: setting && parameters[setting] };
  };
}
