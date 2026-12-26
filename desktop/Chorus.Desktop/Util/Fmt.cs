using System.Globalization;

namespace Chorus.Desktop;

// 界面上的文字格式：时间、时长、token、状态名。数字和单位之间用不换行空格（\u00A0），折行时不会拆成「12」和「分钟」
internal static class Fmt
{
    public static string Vendor(string? v) => v switch
    {
        "codex" => "Codex",
        "claude" or "claude-code" => "Claude Code",
        "agy" => "Antigravity",
        "claude-desktop" => "Claude 桌面端",
        "desktop" => "桌面应用",
        "human" => "本人",
        "chorus" => "Chorus",
        null or "" => "—",
        _ => v,
    };

    public static string MemoryType(string? t) => t switch
    {
        "fact" => "事实",
        "decision" => "决定",
        "practice" => "做法",
        "pitfall" => "踩坑",
        "preference" => "偏好",
        _ => t ?? "—",
    };

    public static string MemoryZone(string? z) => z switch
    {
        "work" => "工作区",
        "private" => "私人区",
        _ => z ?? "—",
    };

    public static string MemoryStatus(string? s) => s switch
    {
        "active" => "有效",
        "disputed" => "有争议",
        "superseded" => "已失效",
        _ => s ?? "—",
    };

    public static Tone MemoryStatusTone(string? s) => s switch
    {
        "active" => Tone.Success,
        "disputed" => Tone.Caution,
        "superseded" => Tone.Neutral,
        _ => Tone.Neutral,
    };

    public static string EvidenceLevel(string? e) => e switch
    {
        "user_confirmed" => "本人确认",
        "user_said" => "本人口述",
        "agent_inferred" => "Agent 推断",
        "imported" => "外部导入",
        "external" => "外部内容",
        _ => e ?? "—",
    };

    public static string SyncState(string? s) => s switch
    {
        "synced" => "已同步",
        "outdated" => "待同步",
        "not_synced" => "未写入",
        "disabled" => "已关闭",
        "mcp_only" => "MCP 加载",
        "skipped_non_default" => "演示目录保护",
        _ => s ?? "—",
    };

    public static Tone SyncStateTone(string? s) => s switch
    {
        "synced" => Tone.Success,
        "outdated" => Tone.Caution,
        "not_synced" => Tone.Accent,
        "mcp_only" => Tone.Accent,
        _ => Tone.Neutral,
    };

    public static string VendorShort(string? v) => v switch
    {
        "codex" => "Codex",
        "claude" => "Claude",
        "agy" => "AGY",
        null or "" => "—",
        _ => v,
    };

    public static string TierLabel(string? tier) => tier switch
    {
        "quick" => "快速",
        "balanced" => "常规",
        "deep" => "深入",
        _ => tier ?? "—",
    };

    public static string ResetShort(string? iso)
    {
        var t = Parse(iso);
        if (t is null) return "";
        var d = t.Value - DateTimeOffset.Now;
        if (d.TotalSeconds <= 0) return "即将重置";
        if (d.TotalMinutes < 60) return $"{Math.Max(1, (int)d.TotalMinutes)}m";
        if (d.TotalHours < 24) return $"{(int)d.TotalHours}h{d.Minutes:00}m";
        return $"{(int)d.TotalDays}d{d.Hours}h";
    }

    public static string RelativeUnix(long ms)
    {
        var d = DateTimeOffset.Now - DateTimeOffset.FromUnixTimeMilliseconds(ms);
        if (d.TotalSeconds < 45) return "刚刚";
        if (d.TotalMinutes < 60) return $"{Math.Max(1, (int)d.TotalMinutes)}\u00A0分钟前";
        if (d.TotalHours < 24) return $"{(int)d.TotalHours}\u00A0小时前";
        if (d.TotalDays < 7) return $"{(int)d.TotalDays}\u00A0天前";
        return DateTimeOffset.FromUnixTimeMilliseconds(ms).ToLocalTime().ToString("M月d日", CultureInfo.InvariantCulture);
    }

    public static string Mode(string m) => m == "write" ? "写" : "只读";

    public static string DispatchStatus(string s) => s switch
    {
        "pending" => "排队中",
        "running" => "运行中",
        "unknown" => "待对账",
        "succeeded" => "成功",
        "failed" => "失败",
        "abandoned" => "已放弃",
        _ => s,
    };

    public static Tone DispatchTone(string s) => s switch
    {
        "pending" or "running" => Tone.Accent,
        "succeeded" => Tone.Success,
        "failed" => Tone.Critical,
        "unknown" => Tone.Caution,
        _ => Tone.Neutral,
    };

    public static string TaskStatus(string s) => s switch
    {
        "open" => "进行中",
        "done" => "已完成",
        "cancelled" => "已取消",
        _ => s,
    };

    public static string AttentionKind(string k) => k switch
    {
        "approval" => "审批",
        "question" => "追问",
        "failed" => "失败",
        "unknown" => "待对账",
        "circuit_open" => "熔断",
        "stalled" => "停工",
        _ => k,
    };

    public static string BoardKind(string k) => k switch
    {
        "contract" => "硬约束",
        "milestone" => "进展",
        "question" => "追问",
        "artifact_ref" => "产物",
        _ => k,
    };

    public static string ApprovalStatus(string s) => s switch
    {
        "pending" => "等你确认",
        "approved" => "已批准",
        "denied" => "已拒绝",
        "expired" => "已过期",
        _ => s,
    };

    public static Tone ApprovalTone(string s) => s switch
    {
        "pending" => Tone.Caution,
        "approved" => Tone.Success,
        "denied" => Tone.Critical,
        _ => Tone.Neutral,
    };

    public static Tone AuditTone(string t) => t switch
    {
        "nominal" => Tone.Success,
        "caution" => Tone.Caution,
        "critical" => Tone.Critical,
        _ => Tone.Neutral,
    };

    public static DateTimeOffset? Parse(string? iso) =>
        DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    public static string Duration(long? ms)
    {
        if (ms is null) return "—";
        var s = ms.Value / 1000.0;
        if (s < 1) return $"{ms}\u00A0毫秒";
        if (s < 60) return $"{s:0}\u00A0秒";
        var total = (long)s;
        if (total < 3600) return $"{total / 60}\u00A0分 {total % 60}\u00A0秒";
        return $"{total / 3600}\u00A0小时 {total % 3600 / 60}\u00A0分";
    }

    public static string Relative(string? iso)
    {
        var t = Parse(iso);
        if (t is null) return "—";
        var d = DateTimeOffset.Now - t.Value;
        if (d.TotalSeconds < 0) return "刚刚";
        if (d.TotalSeconds < 45) return "刚刚";
        if (d.TotalMinutes < 60) return $"{Math.Max(1, (int)d.TotalMinutes)}\u00A0分钟前";
        if (d.TotalHours < 24) return $"{(int)d.TotalHours}\u00A0小时前";
        if (d.TotalDays < 7) return $"{(int)d.TotalDays}\u00A0天前";
        return t.Value.ToLocalTime().ToString("M月d日", CultureInfo.InvariantCulture);
    }

    public static string Clock(string? iso)
    {
        var t = Parse(iso);
        if (t is null) return "—";
        var local = t.Value.ToLocalTime();
        return local.Date == DateTimeOffset.Now.Date ? local.ToString("HH:mm:ss") : local.ToString("MM-dd HH:mm");
    }

    public static string Countdown(string expiresIso)
    {
        var t = Parse(expiresIso);
        if (t is null) return "";
        var d = t.Value - DateTimeOffset.Now;
        if (d.TotalSeconds <= 0) return "已过期";
        if (d.TotalMinutes < 1) return "不到 1\u00A0分钟后过期";
        if (d.TotalMinutes < 60) return $"还剩 {(int)d.TotalMinutes}\u00A0分钟";
        return $"还剩 {(int)d.TotalHours}\u00A0小时 {d.Minutes}\u00A0分";
    }

    public static string Tokens(long n)
    {
        if (n < 1000) return n.ToString(CultureInfo.InvariantCulture);
        if (n < 1_000_000) return (n / 1000.0).ToString(n < 10_000 ? "0.0" : "0", CultureInfo.InvariantCulture) + "k";
        return (n / 1_000_000.0).ToString("0.00", CultureInfo.InvariantCulture) + "M";
    }

    public static string Cost(double? usd) => usd is null ? "—" : "$" + usd.Value.ToString(usd.Value < 10 ? "0.00" : "0.0", CultureInfo.InvariantCulture);

    public static string Bytes(long n)
    {
        if (n < 1024) return $"{n} B";
        if (n < 1024 * 1024) return $"{n / 1024.0:0.0} KB";
        if (n < 1024L * 1024 * 1024) return $"{n / 1024.0 / 1024:0.0} MB";
        return $"{n / 1024.0 / 1024 / 1024:0.00} GB";
    }

    public static string FirstLine(string? s, int max = 140)
    {
        if (string.IsNullOrWhiteSpace(s)) return "";
        var line = s.Trim().Split('\n')[0].Trim();
        return line.Length <= max ? line : line[..(max - 1)] + "…";
    }
}

internal enum Tone
{
    Neutral,
    Accent,
    Success,
    Caution,
    Critical,
}
