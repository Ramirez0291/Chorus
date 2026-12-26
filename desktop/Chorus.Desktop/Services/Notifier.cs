using Chorus.Desktop.Models;
using Microsoft.UI.Dispatching;
using Microsoft.Windows.AppNotifications;
using Microsoft.Windows.AppNotifications.Builder;

namespace Chorus.Desktop.Services;

// 「需要你」出现新的一项时发系统通知。通知里的按钮只会把你带回这个应用，或者打开终端让你亲手确认审批；
// 应用自己从不批准任何东西。这一项处理掉（从「需要你」里消失）后，通知中心里对应的那条也会被收回。
internal sealed class Notifier
{
    private const string Group = "attention";
    private readonly HashSet<string> _seen = new();
    private HashSet<string> _current = new();
    private bool _primed;
    private bool _ready;
    private DispatcherQueue? _ui;

    /// <summary>点了通知或通知上的按钮：参数是通知里带的键值</summary>
    public event Action<IDictionary<string, string>>? Invoked;

    public void Init(DispatcherQueue ui, string iconPath)
    {
        _ui = ui;
        try
        {
            AppNotificationManager.Default.NotificationInvoked += (_, args) =>
            {
                var a = new Dictionary<string, string>(args.Arguments);
                _ui?.TryEnqueue(() => Invoked?.Invoke(a));
            };
            AppNotificationManager.Default.Register("Chorus", new Uri(iconPath));
            _ready = true;
            Log.Info($"通知已注册（系统支持：{AppNotificationManager.IsSupported()}，设置：{AppNotificationManager.Default.Setting}）");
        }
        catch (Exception ex)
        {
            Log.Error("通知注册失败", ex);
        }
    }

    public void Unregister()
    {
        if (!_ready) return;
        try
        {
            AppNotificationManager.Default.Unregister();
        }
        catch
        {
            // 忽略
        }
    }

    /// <summary>每次 bridge 推来 changed 都调一次</summary>
    public void OnChanged(ChangedEvent ev, AppSettings s, bool userIsLooking, ApprovalPopup popup)
    {
        var now = ev.Attention.Select(a => a.Key).ToHashSet();
        // 处理掉的项：把通知中心里对应的通知收回，审批小窗也收起
        foreach (var gone in _current.Where(k => !now.Contains(k)).ToList()) _ = Remove(gone);
        _current = now;
        popup.Sync(ev.Attention);

        var fresh = ev.Attention.Where(a => !_seen.Contains(a.Key)).ToList();
        foreach (var a in fresh) _seen.Add(a.Key);

        // 审批：开着小窗就用小窗（勿扰时也看得见），不再发系统通知，免得一件事提醒两遍
        var freshApprovals = fresh.Where(a => a.Kind == "approval").ToList();
        var toasts = s.PopupApprovals ? fresh.Where(a => a.Kind != "approval").ToList() : fresh;
        if (s.PopupApprovals && freshApprovals.Count > 0 && !userIsLooking)
        {
            var soonest = freshApprovals.OrderBy(a => a.ExpiresAt ?? "").First();
            popup.Show(soonest, ev.Attention.Count(a => a.Kind == "approval"), s.NotifySound);
        }

        if (!_primed)
        {
            // 刚启动时已经在等的：合成一条，别一下子弹一串
            _primed = true;
            if (s.Notify && toasts.Count > 0 && !userIsLooking) Show(Summary(toasts, startup: true), s);
            return;
        }
        if (!s.Notify || toasts.Count == 0 || userIsLooking) return;
        if (toasts.Count > 2)
        {
            Show(Summary(toasts, startup: false), s);
            return;
        }
        foreach (var a in toasts) Show(ForItem(a), s);
    }

    /// <summary>Windows 开着勿扰时返回一句说明；查不到或没开就是 null</summary>
    public static string? QuietModeNote()
    {
        try
        {
            return Windows.UI.Notifications.ToastNotificationManager.GetDefault().NotificationMode switch
            {
                Windows.UI.Notifications.ToastNotificationMode.PriorityOnly => "Windows 现在开着「勿扰」：系统通知只会进通知中心，不会弹出来。审批小窗不受影响；想让其他提醒也弹出，到「设置 › 系统 › 通知 › 设置优先通知」里把 Chorus 加进去。",
                Windows.UI.Notifications.ToastNotificationMode.AlarmsOnly => "Windows 现在只放行闹钟：系统通知不会弹出来。审批小窗不受影响。",
                _ => null,
            };
        }
        catch
        {
            return null;
        }
    }

    public void ShowTest(AppSettings s)
    {
        var b = new AppNotificationBuilder()
            .AddArgument("action", "open")
            .AddText("Chorus 的通知能正常弹出")
            .AddText("出现新的审批、追问、失败时，会像这样提醒你。审批通知会一直停在屏幕上，直到你处理。");
        Show(b, s);
    }

    public void ShowTrayHint(AppSettings s)
    {
        var b = new AppNotificationBuilder()
            .AddArgument("action", "open")
            .AddText("Chorus 还在后台运行")
            .AddText("窗口关了，它还在通知区域（托盘）里。有事需要你时会提醒你；要彻底退出，右键托盘图标选「退出」。");
        Show(b, s, silent: true);
    }

    private static AppNotificationBuilder ForItem(AttentionItem a)
    {
        var b = new AppNotificationBuilder().AddArgument("action", "open").AddArgument("key", a.Key).AddArgument("task", a.TaskId);
        var who = a.Vendor is null ? "" : $"{Fmt.Vendor(a.Vendor)} ";
        switch (a.Kind)
        {
            case "approval":
                var id = a.ApprovalId ?? "";
                b.AddText($"{a.TaskTitle}：有一条审批等你确认")
                    .AddText(Clip(a.Title, 120))
                    .SetAttributionText(a.ExpiresAt is null ? "审批" : Fmt.Countdown(a.ExpiresAt))
                    .AddButton(new AppNotificationButton("去终端批准").AddArgument("action", "approve").AddArgument("approval", id))
                    .AddButton(new AppNotificationButton("拒绝").AddArgument("action", "deny").AddArgument("approval", id))
                    .AddButton(new AppNotificationButton("查看").AddArgument("action", "open").AddArgument("key", a.Key).AddArgument("task", a.TaskId))
                    // 审批会过期：通知停在屏幕上，直到你处理或关掉它
                    .SetScenario(AppNotificationScenario.Reminder);
                break;
            case "question":
                b.AddText($"{a.TaskTitle}：{who}有问题要问你").AddText(Clip(a.Title, 160));
                break;
            case "failed":
                b.AddText($"{a.TaskTitle}：{a.Title}").AddText(Clip(a.Detail ?? "派遣失败了", 160));
                break;
            case "circuit_open":
                b.AddText($"{a.TaskTitle}：已熔断").AddText($"{a.Title}。确认问题解决后再重置熔断。");
                break;
            case "unknown":
                b.AddText($"{a.TaskTitle}：{a.Title}").AddText("worker 没有正常回报，去看看它到底做完没有，再对账。");
                break;
            case "stalled":
                b.AddText($"{a.TaskTitle}：协作停下来了").AddText(Clip(a.Title, 160));
                break;
            default:
                b.AddText($"{a.TaskTitle}：{a.Title}");
                break;
        }
        if (a.Kind != "approval") b.AddButton(new AppNotificationButton("查看").AddArgument("action", "open").AddArgument("key", a.Key).AddArgument("task", a.TaskId));
        b.SetTag(Tag(a.Key)).SetGroup(Group);
        return b;
    }

    private static AppNotificationBuilder Summary(List<AttentionItem> items, bool startup)
    {
        var approvals = items.Count(a => a.Kind == "approval");
        var head = startup ? $"有 {items.Count} 件事在等你" : $"又有 {items.Count} 件事需要你";
        var body = string.Join("、", items.GroupBy(a => a.Kind).Select(g => $"{Fmt.AttentionKind(g.Key)} {g.Count()}"));
        var b = new AppNotificationBuilder()
            .AddArgument("action", "open")
            .AddText(approvals > 0 ? $"{head}，其中 {approvals} 条审批" : head)
            .AddText(body)
            .AddButton(new AppNotificationButton("打开 Chorus").AddArgument("action", "open"));
        b.SetTag("summary").SetGroup(Group);
        return b;
    }

    private void Show(AppNotificationBuilder b, AppSettings s, bool silent = false)
    {
        if (!_ready)
        {
            Log.Info("通知没注册成功，这条不发");
            return;
        }
        try
        {
            if (silent || !s.NotifySound) b.MuteAudio();
            var n = b.BuildNotification();
            AppNotificationManager.Default.Show(n);
            Log.Info($"通知已发出（id {n.Id}，设置：{AppNotificationManager.Default.Setting}）");
        }
        catch (Exception ex)
        {
            Log.Error("通知发送失败", ex);
        }
    }

    private async Task Remove(string key)
    {
        if (!_ready) return;
        try
        {
            await AppNotificationManager.Default.RemoveByTagAndGroupAsync(Tag(key), Group);
        }
        catch
        {
            // 忽略
        }
    }

    // 标签最长 64 个字符
    private static string Tag(string key) => key.Length <= 64 ? key : key[..64];

    private static string Clip(string s, int max)
    {
        var line = s.Replace('\r', ' ').Replace('\n', ' ').Trim();
        return line.Length <= max ? line : line[..(max - 1)] + "…";
    }
}
