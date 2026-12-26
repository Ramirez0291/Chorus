using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Chorus.Desktop.Pages;

// 几个页面共用的列表行：需要你、派遣、任务、审批、布告板、审计事件、会话。
// 都是放进 Ui.Group 的行：同一组共用一张卡片，靠行间留白分开。
internal static class Parts
{
    private static Navigator Nav => App.Instance.Window!.Navigator;

    public static void OpenTask(string taskId) => App.Instance.Window!.OpenTaskInWorkspace(taskId);
    public static void OpenDispatch(long dispatchId) => Nav.Push(new DispatchDetailPage(dispatchId));

    /// <summary>去终端批准/拒绝：打开终端，由人在终端里亲手确认</summary>
    public static void Decide(string verb, string approvalId)
    {
        var err = Terminal.DecideApproval(verb, approvalId);
        if (err is not null) App.Instance.ShowMessage("没能打开终端", $"{err}\n\n也可以复制命令，自己到终端里执行。");
    }

    public static Button[] DecisionButtons(string approvalId)
    {
        var approve = new Button { Content = "去终端批准…", Style = Ui.S("AccentButtonStyle") };
        ToolTipService.SetToolTip(approve, "打开一个终端窗口：先显示审批内容，你确认后把审批 id 再输一遍才算批准。这个应用自己不会批准任何东西。");
        approve.Click += (_, _) => Decide("approve", approvalId);
        var deny = new Button { Content = "拒绝…" };
        ToolTipService.SetToolTip(deny, "同样在终端里输入审批 id 确认");
        deny.Click += (_, _) => Decide("deny", approvalId);
        return [approve, deny];
    }

    private static (string Glyph, string Style) AttentionIcon(string kind) => kind switch
    {
        "approval" => ("", "IconCaution"),
        "question" => ("", "IconCaution"),
        "unknown" => ("", "IconCaution"),
        "circuit_open" => ("", "IconCritical"),
        // Segoe Fluent Icons 的暂停
        "stalled" => ("\uE769", "IconCaution"),
        _ => ("", "IconCritical"),
    };

    /// <summary>「需要你」的一项：说清是什么、在哪个任务，下面是处理入口</summary>
    public static FrameworkElement Attention(AttentionItem a, List<Action> tickers)
    {
        var (glyph, iconStyle) = AttentionIcon(a.Kind);
        var when = Ui.Num(new TextBlock { Style = Ui.S("CaptionSecondary"), TextWrapping = TextWrapping.NoWrap });
        if (a.Kind == "approval" && a.ExpiresAt is not null)
        {
            void Tick() => when.Text = Fmt.Countdown(a.ExpiresAt);
            Tick();
            tickers.Add(Tick);
        }
        else
        {
            when.Text = Fmt.Relative(a.CreatedAt);
        }
        var meta = Ui.Caption(Ui.Meta(a.TaskTitle, a.DispatchId is long d ? $"d{d}" : null, a.Vendor is null ? null : Fmt.Vendor(a.Vendor)), wrap: false);
        var body = Ui.V(4, Ui.Split(Ui.Line(8, 1, Ui.Strong(Fmt.AttentionKind(a.Kind), wrap: false), meta), when));
        body.Children.Add(a.Kind == "approval" ? Ui.Code(a.Title) : Ui.Prose(a.Title, select: true, maxLines: 3));
        if (!string.IsNullOrWhiteSpace(a.Detail)) body.Children.Add(Ui.Note(a.Detail!, select: true, maxLines: 3));

        var buttons = Ui.H(8);
        if (a.ApprovalId is string id)
            foreach (var b in DecisionButtons(id)) buttons.Children.Add(b);
        var view = new Button { Content = a.DispatchId is long dd ? $"查看 d{dd}" : "查看任务" };
        view.Click += (_, _) =>
        {
            if (a.DispatchId is long x) OpenDispatch(x);
            else OpenTask(a.TaskId);
        };
        buttons.Children.Add(view);
        if (a.Actions.Count > 0) buttons.Children.Add(Ui.CommandsButton(a.Kind == "approval" ? "复制命令" : "处理办法", a.Actions));
        body.Children.Add(Ui.Actions(buttons));
        return Ui.Row(Ui.WithIcon(Ui.Icon(glyph, iconStyle, 18), body));
    }

    public static FrameworkElement DispatchRow(DispatchView d, bool showTask, List<Action> tickers)
    {
        var tone = Fmt.DispatchTone(d.Status);
        var line1 = Ui.Line(8, 1,
            Ui.Strong($"d{d.DispatchId}", wrap: false),
            Ui.Text(Ui.Meta(Fmt.Vendor(d.Vendor), Fmt.Mode(d.Mode), d.Model), "SecondaryText", wrap: false),
            Ui.Badge(Fmt.DispatchStatus(d.Status), tone),
            d.HasQuestion ? Ui.Badge("提了问题", Tone.Caution) : null,
            d.StaleRejections > 0 ? Ui.Badge($"迟到回报 ×{d.StaleRejections}", Tone.Neutral) : null);
        var gist = d.Status is "failed" or "unknown" ? Fmt.FirstLine(d.Error ?? d.Summary) : Fmt.FirstLine(d.Summary);
        var line2 = Ui.Meta(showTask ? d.TaskTitle : null, gist);
        var left = Ui.V(4, line1);
        if (!string.IsNullOrEmpty(line2)) left.Children.Add(Ui.Text(line2, "CaptionSecondary", wrap: false));

        var duration = Ui.Num(new TextBlock { HorizontalAlignment = HorizontalAlignment.Right });
        var started = Fmt.Parse(d.StartedAt);
        if (d.Status is "running" or "pending" && started is not null)
        {
            void Tick() => duration.Text = Fmt.Duration((long)(DateTimeOffset.Now - started.Value).TotalMilliseconds);
            Tick();
            tickers.Add(Tick);
        }
        else
        {
            duration.Text = Fmt.Duration(d.DurationMs);
        }
        var usage = d.Usage is null ? null : Ui.Meta($"{Fmt.Tokens(d.Usage.InputTokens + d.Usage.OutputTokens)} tokens", d.Usage.CostUsd is null ? null : Fmt.Cost(d.Usage.CostUsd));
        var when = d.Status is "running" or "pending" ? $"{Fmt.Clock(d.StartedAt ?? d.CreatedAt)} 开始" : Fmt.Relative(d.EndedAt ?? d.CreatedAt);
        var right = Ui.V(4, duration, Ui.Num(new TextBlock { Text = Ui.Meta(usage, when), Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Right }));
        return Ui.Row(Ui.Split(left, Ui.H(12, right, Ui.Chevron()), 24), () => OpenDispatch(d.DispatchId));
    }

    public static FrameworkElement TaskRow(TaskSummaryView t)
    {
        var line1 = Ui.H(8, Ui.Strong(t.Title, wrap: false));
        if (t.Status != "open") line1.Children.Add(Ui.Badge(Fmt.TaskStatus(t.Status), Tone.Neutral));
        if (t.CircuitOpen) line1.Children.Add(Ui.Badge("已熔断", Tone.Critical));
        else if (t.LastDispatch?.Status == "failed") line1.Children.Add(Ui.Badge("上次失败", Tone.Critical));
        if (t.Counts.PendingApprovals > 0) line1.Children.Add(Ui.Badge($"{t.Counts.PendingApprovals} 条待批", Tone.Caution));
        if (t.Counts.OpenQuestions > 0) line1.Children.Add(Ui.Badge($"{t.Counts.OpenQuestions} 个追问", Tone.Caution));
        if (t.Counts.Unknown > 0) line1.Children.Add(Ui.Badge("待对账", Tone.Caution));
        if (t.Counts.Running > 0) line1.Children.Add(Ui.Badge("运行中", Tone.Accent));
        var left = Ui.V(3, line1);
        var goal = Fmt.FirstLine(t.Goal);
        if (goal.Length > 0) left.Children.Add(Ui.Text(goal, "CaptionSecondary", wrap: false));
        var stats = t.Counts.Dispatches == 0 ? "还没派遣过" : $"{t.Counts.Dispatches} 次派遣 · 成功 {t.Counts.Succeeded} · 失败 {t.Counts.Failed}";
        var right = Ui.V(2,
            new TextBlock { Text = Fmt.Relative(t.UpdatedAt), Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Right },
            new TextBlock { Text = stats, Style = Ui.S("CaptionSecondary"), HorizontalAlignment = HorizontalAlignment.Right });
        return Ui.Row(Ui.Split(left, Ui.H(12, right, Ui.Chevron())), () => OpenTask(t.TaskId));
    }

    public static FrameworkElement Approval(ApprovalView ap, List<Action> tickers)
    {
        var when = Ui.Num(new TextBlock { Style = Ui.S("CaptionSecondary"), TextWrapping = TextWrapping.NoWrap });
        if (ap.Status == "pending")
        {
            void Tick() => when.Text = Fmt.Countdown(ap.ExpiresAt);
            Tick();
            tickers.Add(Tick);
        }
        else
        {
            when.Text = Fmt.Relative(ap.DecidedAt ?? ap.CreatedAt);
        }
        var kind = ap.Kind == "human_permission" ? "要人批准的操作" : "有歧义，需要你拍板";
        var head = Ui.Split(Ui.Line(8, 1, Ui.Badge(Fmt.ApprovalStatus(ap.Status), Fmt.ApprovalTone(ap.Status)), Ui.Text(Ui.Meta(kind, ap.ApprovalId, ap.DispatchId is long d ? $"d{d}" : null), "CaptionSecondary", wrap: false)), when);
        var body = Ui.V(4, head, Ui.Code(ap.Action), Ui.Note($"范围：{ap.Scope}", select: true));
        if (ap.Status == "pending")
        {
            var buttons = Ui.H(8, DecisionButtons(ap.ApprovalId));
            if (ap.Actions.Count > 0) buttons.Children.Add(Ui.CommandsButton("复制命令", ap.Actions));
            body.Children.Add(Ui.Actions(buttons));
        }
        else if (ap.DecidedBy is not null)
        {
            body.Children.Add(Ui.Caption($"{ap.DecidedBy}（{ap.DecidedVia ?? "?"}）在 {Fmt.Clock(ap.DecidedAt)} {Fmt.ApprovalStatus(ap.Status)}"));
        }
        return Ui.Row(body);
    }

    public static FrameworkElement BoardEntry(BoardEntryView e, Dictionary<string, bool> expanded)
    {
        var tone = e.Kind switch
        {
            "contract" => Tone.Accent,
            "question" => Tone.Caution,
            _ => Tone.Neutral,
        };
        var badges = Ui.Line(8, 2,
            Ui.Badge(Fmt.BoardKind(e.Kind), tone),
            e.Status == "resolved" ? Ui.Badge("已解决", Tone.Success) : e.Status == "superseded" ? Ui.Badge("已作废", Tone.Neutral) : null,
            Ui.Text(Ui.Meta(e.Author, e.To is null ? null : $"写给 {e.To}", e.DispatchId is long d ? $"d{d}" : null, e.EntryId), "CaptionSecondary", wrap: false));
        var body = Ui.V(4, Ui.Split(badges, Ui.Caption(Fmt.Relative(e.CreatedAt), wrap: false)));
        var text = e.Body.Trim();
        if (text.Length > 360 || text.Count(c => c == '\n') > 6)
            body.Children.Add(Ui.Expander($"board:{e.EntryId}", Fmt.FirstLine(text, 90), Ui.Prose(text, select: true), expanded));
        else
            body.Children.Add(Ui.Prose(text, select: true));
        if (e.Refs.Count > 0) body.Children.Add(Ui.Caption("引用：" + string.Join("、", e.Refs)));
        return Ui.Row(body);
    }

    public static FrameworkElement AuditRow(AuditView ev, bool showTask)
    {
        // 时间、事情、出处三列对齐，从左往右读
        var g = new Grid { ColumnSpacing = 12, Padding = new Thickness(14, 7, 14, 7) };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(Ui.Wide(80)) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3, GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(2, GridUnitType.Star) });
        var cells = new FrameworkElement[]
        {
            Ui.Num(Ui.Caption(Fmt.Clock(ev.Ts), wrap: false)),
            Ui.Line(8, 1, Ui.Dot(Fmt.AuditTone(ev.Tone), 7), Ui.Text(ev.Label, null, wrap: false)),
            Ui.Caption(Ui.Meta(showTask ? ev.TaskId : null, ev.DispatchId is long d ? $"d{d}" : null, ev.Event), wrap: false),
        };
        for (var i = 0; i < cells.Length; i++)
        {
            cells[i].VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(cells[i], i);
            g.Children.Add(cells[i]);
        }
        var detail = ev.Detail.ValueKind is System.Text.Json.JsonValueKind.Undefined or System.Text.Json.JsonValueKind.Null ? null : ev.Detail.GetRawText();
        var row = new Border { Child = g };
        if (detail is not null) ToolTipService.SetToolTip(row, detail.Length > 600 ? detail[..600] + "…" : detail);
        return row;
    }

    public static FrameworkElement Session(SessionCursorView s)
    {
        var behind = s.BehindBy == 0 ? "布告板已同步" : $"还有 {s.BehindBy} 条没推给它";
        return Ui.Row(Ui.V(3,
            Ui.Split(Ui.Strong(Ui.Meta(Fmt.Vendor(s.Vendor), s.Profile)), Ui.Caption(Fmt.Relative(s.UpdatedAt), wrap: false)),
            Ui.Mono(s.NativeSessionId),
            Ui.Caption($"{behind} · 工作目录 {s.Workdir}")));
    }
}
