/**
 * 危险命令黑名单：沿用旧 `dangerous-cmd-confirm` 扩展的匹配模式与归一化配置，
 * 但匹配本身通过权限规则的 `commandOptions` 交给统一规则引擎执行。
 *
 * 这些规则只是内置默认 `ask` 规则；用户可以在 `rules.json` 里写同 id 规则覆盖
 * 包装器 / 分段等选项，或用 `allow` / `deny` 压过它。
 */

import { commandCandidates } from "./rules/command-match.js";
import type { CommandMatchOptions } from "./rules/types.js";

/** 内置危险命令规则使用的命令归一化配置；也是规则文件里可自行设置的同名字段。 */
export const DANGEROUS_COMMAND_OPTIONS: CommandMatchOptions = {
  wrappers: ["rtk\\s+", "command\\s+"],
  envAssignments: true,
  env: true,
  stderrRedirects: true,
  splitSegments: true,
  splitPipes: true,
  includeRaw: true,
  flags: "i",
};

/** 黑名单。不拦 mkdir/cp/装包。 */
export const DANGEROUS_COMMAND_PATTERNS: readonly { name: string; label: string; re: RegExp }[] = [
  // 删文件 / 盘
  { name: "rm", label: "删除文件", re: /\brm\b/i },
  { name: "rmdir", label: "删除目录", re: /\brmdir\b/i },
  { name: "unlink", label: "删除文件链接", re: /\bunlink\b/i },
  { name: "shred", label: "粉碎文件", re: /\bshred\b/i },
  { name: "truncate", label: "截断文件", re: /\btruncate\b/i },
  { name: "dd", label: "直接读写块设备", re: /\bdd\b/i },
  { name: "mkfs", label: "格式化文件系统", re: /\bmkfs(\.\w+)?\b/i },
  { name: "wipefs", label: "擦除文件系统签名", re: /\bwipefs\b/i },
  { name: "blkdiscard", label: "丢弃块设备数据", re: /\bblkdiscard\b/i },
  { name: "partition", label: "修改磁盘分区", re: /\b(fdisk|sfdisk|cfdisk|parted|gdisk|sgdisk)\b/i },
  { name: "lvm-remove", label: "删除 LVM 卷", re: /\b(lvremove|vgremove|pvremove)\b/i },
  { name: "cryptsetup", label: "操作加密卷", re: /\bcryptsetup\b/i },
  { name: "zfs-destroy", label: "销毁 ZFS 数据集", re: /\bzfs\s+destroy\b/i },
  { name: "btrfs-delete", label: "删除 Btrfs 子卷", re: /\bbtrfs\s+(subvolume\s+)?delete\b/i },
  { name: "nvme-format", label: "格式化 NVMe", re: /\bnvme\s+format\b/i },
  { name: "dev-redirect", label: "重定向写入块设备", re: /(?:>|tee\b).*\/dev\/(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|mapper\/)/i },

  // 危险权限变更
  { name: "chmod-777", label: "设置过宽权限", re: /\bchmod\b.*\b7{3,4}\b/i },
  { name: "chmod-recursive", label: "递归修改权限", re: /\bchmod\s+.*-R\b/i },
  { name: "chmod-setuid", label: "设置 setuid/setgid 权限", re: /\bchmod\b[^\n]*?[ugoa]*\+s\b|\bchmod\b.*\b[0-7]*[4567][0-7]{3}\b/i },
  { name: "chown", label: "修改文件属主", re: /\bchown\b/i },

  // 提权 / 关机 / 账户
  { name: "sudo", label: "提权执行", re: /\bsudo\b/i },
  { name: "su", label: "切换用户", re: /(^|[;&|]\s*)su\b/i },
  { name: "doas", label: "提权执行", re: /\bdoas\b/i },
  { name: "pkexec", label: "提权执行", re: /\bpkexec\b/i },
  { name: "run0", label: "提权执行", re: /\brun0\b/i },
  { name: "reboot", label: "关机或重启", re: /\b(reboot|poweroff|halt|shutdown)\b/i },
  { name: "systemctl", label: "变更系统服务", re: /\bsystemctl\s+(start|stop|restart|enable|disable|mask)\b/i },
  { name: "kill", label: "结束进程", re: /\b(kill|pkill|killall)\b/i },
  { name: "user-admin", label: "修改用户或账户", re: /\b(userdel|useradd|usermod|groupdel|groupadd|passwd|visudo|chage)\b/i },
  { name: "crontab-wipe", label: "清空定时任务", re: /\bcrontab\b(?:\s+-u\s+\S+)?\s+-r\b/i },

  // 防火墙
  { name: "firewall-flush", label: "清空或关闭防火墙", re: /\b(iptables|ip6tables)\b.*\s-F\b|\bnft\s+flush\b|\bufw\b.*\b(--force\s+)?(reset|disable)\b/i },

  // git / 容器 / rsync
  { name: "git-destructive", label: "破坏性 Git 操作", re: /\bgit\s+(reset|checkout\s+--|clean|push\s+.*--force|push\s+-f|push\s+--mirror|filter-branch|filter-repo|rebase|cherry-pick|revert|branch\s+-[dD])\b/i },
  { name: "docker-destructive", label: "破坏性容器操作", re: /\b(docker|podman)\s+(rm|rmi|system\s+prune|volume\s+(rm|prune)|compose\s+down\b.*-v)\b/i },
  { name: "rsync-delete", label: "删除式同步", re: /\brsync\b.*\s--delete\b/i },

  // curl|sh / sed -i / 发版
  { name: "curl-pipe-sh", label: "下载后直接执行", re: /\b(curl|wget)\b.*\|\s*(sudo\s+)?(ba)?sh\b|\b(ba)?sh\s+<\(\s*(curl|wget)\b/i },
  { name: "find-write", label: "find 删除或执行命令", re: /\bfind\b.*\s-(?:delete|exec(?:dir)?|ok(?:dir)?)\b/i },
  { name: "sed-inplace", label: "原地修改文件", re: /\bsed\b(?:\s|.*\s)-(?:[A-Za-z]*i\b|-in-place\b)/i },
  { name: "perl-inplace", label: "原地修改文件", re: /\bperl\b.*\s-[a-zA-Z]*i[a-zA-Z]*\b/i },
  { name: "publish", label: "发布包", re: /\b(npm|pnpm|yarn)\s+publish\b/i },
];

/** 返回命中的危险模式名；空数组表示未命中。 */
export function dangerousCommandTags(command: string): string[] {
  const hits = new Set<string>();
  const candidates = commandCandidates(command, DANGEROUS_COMMAND_OPTIONS);
  for (const text of candidates) {
    for (const { name, re } of DANGEROUS_COMMAND_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(text)) hits.add(name);
    }
  }
  return [...hits];
}

/** 给规则/诊断返回原因串；未命中返回 undefined。 */
export function dangerousCommandReason(command: string): string | undefined {
  const hits = dangerousCommandTags(command);
  if (!hits.length) return undefined;
  const labels = hits.map((name) => DANGEROUS_COMMAND_PATTERNS.find((p) => p.name === name)?.label ?? name);
  return `危险命令（${labels.join("、")}）`;
}
