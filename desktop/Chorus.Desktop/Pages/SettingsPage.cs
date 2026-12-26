using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Storage.Pickers;
using Windows.System;
using WinRT.Interop;

namespace Chorus.Desktop.Pages;

// 设置：上半是这个应用自己的（开机启动、托盘、通知、外观），存在本机；
// 中间是 Chorus 的（派遣默认值、审批有效期、复制命令的开头），存在数据目录的 config.json，经 bridge 改，带改动历史；
// 最后是数据目录、各家 CLI、安全底线和版本信息。
internal sealed class SettingsPage : PageBase
{
    private readonly StackPanel _changes = new();
    private List<SettingField> _fields = new();

    protected override bool RefreshOnDataChange => false;

    public SettingsPage() : base() { }

    private static AppSettings Local => App.Instance.Settings;

    protected override async Task Load()
    {
        SettingsView? s = null;
        DoctorReportView? doc = null;
        Exception? error = null;
        try
        {
            s = await Svc.Call<SettingsView>("settings");
            try { doc = await Svc.Call<DoctorReportView>("doctor"); } catch { }
        }
        catch (Exception ex)
        {
            error = ex;
        }
        Begin();
        if (doc is not null) RenderDoctor(doc);
        RenderApp();
        if (s is not null)
        {
            _fields = s.Fields;
            RenderChorus(s);
        }
        else
        {
            Add(Ui.SectionHeader("Chorus"));
            Add(new InfoBar { Severity = InfoBarSeverity.Informational, Title = "连上 Chorus 之后才能改这部分", Message = error is BridgeException be ? be.Error.Message : error?.Message ?? "", IsOpen = true, IsClosable = false });
        }
        RenderData(s);
        if (s is not null) RenderAgents(s);
        RenderAbout(s);
    }

    // ---------------- 环境诊断与一键接入 (Doctor) ----------------

    private void RenderDoctor(DoctorReportView doc)
    {
        var goPersonas = Ui.SmallButton("去人格与同步 →");
        goPersonas.Click += (_, _) => App.Instance.Window?.GoTo("personas");

        var recheck = Ui.SmallButton("重新诊断");
        recheck.Click += (_, _) => _ = Refresh(force: true);

        var summaryNote = $"{doc.Summary.Ok} 项正常" +
            (doc.Summary.Warn > 0 ? $" · {doc.Summary.Warn} 项建议处理" : "") +
            (doc.Summary.Fail > 0 ? $" · {doc.Summary.Fail} 项异常" : "");
        Add(Ui.SectionHeader("环境诊断与一键接入（Doctor）", summaryNote, Ui.H(8, goPersonas, recheck)));

        var rows = new List<UIElement>();
        foreach (var c in doc.Checks)
        {
            var tone = c.Status == "ok" ? Tone.Success : c.Status == "warn" ? Tone.Caution : Tone.Critical;
            // 正常的只写两个字，要处理的才上色块，一眼先看到它们
            var state = c.Status == "ok" ? (FrameworkElement)Ui.Caption("正常", wrap: false) : Ui.Badge(c.Status == "warn" ? "建议处理" : "异常", tone);
            var text = Ui.V(4, Ui.Text(c.Title), Ui.Note(c.Detail));
            if (!string.IsNullOrEmpty(c.FixHint)) text.Children.Add(Ui.Note($"建议：{c.FixHint}"));
            var row = Ui.Split(Ui.WithIcon(Ui.Dot(tone, 7), text, 10), state, 24);
            state.VerticalAlignment = VerticalAlignment.Top;
            rows.Add(Ui.Row(row));
        }

        if (doc.McpGuides.Count > 0)
        {
            var guidesPanel = Ui.V(24);
            foreach (var g in doc.McpGuides)
            {
                var block = Ui.V(8,
                    Ui.Split(Ui.Strong(Ui.Meta(g.DisplayName, g.Title)), Ui.CopyButton(g.Snippet, "复制配置")),
                    Ui.Code(g.Snippet),
                    Ui.Note(g.Note));
                if (!string.IsNullOrEmpty(g.BootstrapPrompt))
                {
                    block.Children.Add(Ui.Split(Ui.Caption("Claude 桌面端首次引导词："), Ui.CopyButton(g.BootstrapPrompt!, "复制引导词")));
                    block.Children.Add(Ui.Code(g.BootstrapPrompt!));
                }
                guidesPanel.Children.Add(block);
            }
            rows.Add(Ui.Row(Ui.Expander("doctor-mcp-guides", "各 Agent 一键 MCP 接入配置（点击展开复制）", guidesPanel, Expanded)));
        }

        Add(Ui.Group(rows));
    }

    /// <summary>设置行：左边名称和说明，右边控件</summary>
    private static FrameworkElement Setting(string? glyph, string header, string? description, FrameworkElement control, FrameworkElement? below = null)
    {
        var text = Ui.V(4, Ui.Text(header, null));
        text.VerticalAlignment = VerticalAlignment.Center;
        if (!string.IsNullOrEmpty(description)) text.Children.Add(Ui.Note(description!));
        if (below is not null) text.Children.Add(below);
        FrameworkElement left = glyph is null ? text : Ui.WithIcon(Ui.Icon(glyph, "IconSecondary", 16), text, 14);
        left.VerticalAlignment = VerticalAlignment.Center;
        var row = Ui.Row(Ui.Split(left, control, 24));
        ((Border)row).MinHeight = 56;
        return row;
    }

    private static ToggleSwitch Toggle(bool on, Action<bool> changed)
    {
        var t = new ToggleSwitch { IsOn = on, OnContent = "", OffContent = "", MinWidth = 0, Margin = new Thickness(0, 0, -12, 0) };
        t.Toggled += (_, _) => changed(t.IsOn);
        return t;
    }

    // ---------------- 应用 ----------------

    private void RenderApp()
    {
        Add(Ui.SectionHeader("应用"));
        ToggleSwitch? sound = null;
        var notify = Toggle(Local.Notify, on =>
        {
            Local.Notify = on;
            Local.Save();
            if (sound is not null) sound.IsEnabled = on;
        });
        sound = Toggle(Local.NotifySound, on =>
        {
            Local.NotifySound = on;
            Local.Save();
        });
        sound.IsEnabled = Local.Notify;
        var test = new Button { Content = "发一条试试" };
        test.Click += (_, _) => App.Instance.Notifier.ShowTest(Local);

        var theme = new ComboBox { MinWidth = 130 };
        foreach (var (label, value) in new[] { ("跟随系统", "system"), ("浅色", "light"), ("深色", "dark") })
        {
            var item = new ComboBoxItem { Content = label, Tag = value };
            theme.Items.Add(item);
            if (value == Local.Theme) theme.SelectedItem = item;
        }
        theme.SelectionChanged += (_, _) =>
        {
            if (theme.SelectedItem is not ComboBoxItem it) return;
            Local.Theme = (string)it.Tag;
            Local.Save();
            App.Instance.RaiseThemeChanged();
        };

        var startMenu = new Button();
        void SyncStartMenu() => startMenu.Content = Shortcut.Exists() ? "从开始菜单移除" : "添加到开始菜单";
        SyncStartMenu();
        startMenu.Click += (_, _) =>
        {
            try
            {
                if (Shortcut.Exists()) Shortcut.Remove();
                else Shortcut.Create();
            }
            catch (Exception ex)
            {
                App.Instance.ShowMessage("没能改开始菜单", ex.Message);
            }
            SyncStartMenu();
        };

        var quiet = Notifier.QuietModeNote();
        if (quiet is not null) Add(new InfoBar { Severity = InfoBarSeverity.Warning, Title = "勿扰开着", Message = quiet, IsOpen = true, IsClosable = false });
        Add(Ui.Group(
            Setting("", "开始菜单", "加一个「Chorus」快捷方式，以后在开始菜单里搜 Chorus 就能打开。", startMenu),
            Setting("", "开机时启动", "登录 Windows 后在后台启动，只待在通知区域（托盘），不弹窗口。", Toggle(Autostart.IsEnabled(), on =>
            {
                try
                {
                    Autostart.Set(on);
                }
                catch (Exception ex)
                {
                    App.Instance.ShowMessage("没能改开机启动", ex.Message);
                }
            })),
            Setting("", "关闭窗口时留在托盘", "关掉窗口也不退出，继续在后台提醒你。彻底退出：右键托盘图标选「退出」。", Toggle(Local.CloseToTray, on =>
            {
                Local.CloseToTray = on;
                Local.Save();
            })),
            Setting("", "新审批时在右下角弹小窗", "置顶的小卡片，不受 Windows 勿扰影响，也不抢你正在打字的窗口的焦点；审批处理掉或过期后自己收起。", Toggle(Local.PopupApprovals, on =>
            {
                Local.PopupApprovals = on;
                Local.Save();
            })),
            Setting("", "其他事用系统通知提醒", "新的追问、失败、熔断、待对账发系统通知；关掉上面的小窗时，审批也走系统通知。", notify),
            Setting("", "通知声音", null, Ui.H(12, test, sound)),
            Setting("", "外观", null, theme)));
    }

    // ---------------- Chorus（config.json） ----------------

    private void RenderChorus(SettingsView s)
    {
        var groups = new[]
        {
            ("dispatch", "派遣默认值", "派遣时没写参数就用这些"),
            ("memory", "记忆与人格交接", "控制跨厂商派遣时是否附带本地工作区软记忆与目标人格"),
            ("approvals", "审批", null),
            ("panel", "复制命令", null),
        };
        foreach (var (group, title, note) in groups)
        {
            var fields = s.Fields.Where(f => f.Group == group).ToList();
            if (fields.Count == 0) continue;
            Add(Ui.SectionHeader(title, note));
            Add(Ui.Group(fields.Select(f => FieldRow(f, At(s.Values, f.Key), group == "panel" ? $"现在用的是：{s.EffectiveCliPrefix}" : null))));
        }

        Add(Ui.SectionHeader("最近的改动", "和设置一起存在数据目录的 config.json 里"));
        Add(Ui.Group(Ui.Row(_changes)));
        RenderChanges(s.RecentChanges);
    }

    private static JsonElement? At(JsonElement root, string key)
    {
        var cur = root;
        foreach (var p in key.Split('.'))
        {
            if (cur.ValueKind != JsonValueKind.Object || !cur.TryGetProperty(p, out var next)) return null;
            cur = next;
        }
        return cur;
    }

    private static JsonObject Patch(string key, JsonNode? value)
    {
        var parts = key.Split('.');
        var root = new JsonObject();
        var cur = root;
        for (var i = 0; i < parts.Length - 1; i++)
        {
            var next = new JsonObject();
            cur[parts[i]] = next;
            cur = next;
        }
        cur[parts[^1]] = value;
        return root;
    }

    private FrameworkElement FieldRow(SettingField f, JsonElement? value, string? note)
    {
        var error = new TextBlock { Style = Ui.S("ErrorText"), Visibility = Visibility.Collapsed };
        var saved = Ui.Icon("", "IconSuccess", 14);
        saved.Opacity = 0;

        async Task Commit(JsonNode? v)
        {
            try
            {
                var view = await Svc.Call<SettingsView>("updateSettings", new { patch = Patch(f.Key, v) });
                error.Visibility = Visibility.Collapsed;
                saved.Opacity = 1;
                var timer = DispatcherQueue.CreateTimer();
                timer.Interval = TimeSpan.FromSeconds(1.5);
                timer.IsRepeating = false;
                timer.Tick += (_, _) => saved.Opacity = 0;
                timer.Start();
                RenderChanges(view.RecentChanges);
            }
            catch (Exception ex)
            {
                error.Text = ex is BridgeException be ? be.Error.Message : ex.Message;
                error.Visibility = Visibility.Visible;
            }
        }

        FrameworkElement control;
        switch (f.Type)
        {
            case "boolean":
                control = Toggle(value?.ValueKind == JsonValueKind.True, on => _ = Commit(JsonValue.Create(on)));
                break;
            case "enum":
                var box = new ComboBox { MinWidth = 180 };
                foreach (var o in f.Options ?? new())
                {
                    var item = new ComboBoxItem { Content = o.Label, Tag = o.Value };
                    box.Items.Add(item);
                    if (value?.ValueKind == JsonValueKind.String && value.Value.GetString() == o.Value) box.SelectedItem = item;
                }
                box.SelectionChanged += (_, _) =>
                {
                    if (box.SelectedItem is ComboBoxItem it) _ = Commit(JsonValue.Create((string)it.Tag));
                };
                control = box;
                break;
            case "integer":
                var nb = new NumberBox
                {
                    Minimum = f.Min ?? double.MinValue,
                    Maximum = f.Max ?? double.MaxValue,
                    Value = value?.ValueKind == JsonValueKind.Number ? value.Value.GetDouble() : double.NaN,
                    SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact,
                    SmallChange = (f.Max ?? 0) >= 10000 ? 1000 : 5,
                    LargeChange = (f.Max ?? 0) >= 10000 ? 5000 : 30,
                    MinWidth = 140,
                };
                var last = nb.Value;
                nb.ValueChanged += (sender, args) =>
                {
                    if (double.IsNaN(args.NewValue))
                    {
                        nb.Value = last;
                        return;
                    }
                    var v = (int)Math.Round(args.NewValue);
                    if (v == (int)Math.Round(last)) return;
                    last = v;
                    _ = Commit(JsonValue.Create(v));
                };
                control = nb;
                break;
            default:
                var tb = new TextBox { Text = value?.ValueKind == JsonValueKind.String ? value.Value.GetString() ?? "" : "", PlaceholderText = f.Placeholder ?? "", MinWidth = 200 };
                var committed = tb.Text;
                void Save()
                {
                    var text = tb.Text.Trim();
                    if (text == committed) return;
                    committed = text;
                    _ = Commit(JsonValue.Create(text));
                }
                tb.LostFocus += (_, _) => Save();
                tb.KeyDown += (_, e) =>
                {
                    if (e.Key == VirtualKey.Enter) Save();
                };
                control = tb;
                break;
        }
        var help = note is null ? f.Help : $"{f.Help} {note}";
        return Setting(null, f.Label, help, Ui.H(8, saved, control), error);
    }

    private void RenderChanges(List<AuditView> changes)
    {
        _changes.Children.Clear();
        _changes.Spacing = 12;
        if (changes.Count == 0)
        {
            _changes.Children.Add(Ui.Caption("还没改过。"));
            return;
        }
        foreach (var c in changes.Take(8))
        {
            var via = c.Detail.ValueKind == JsonValueKind.Object && c.Detail.TryGetProperty("via", out var v) ? v.GetString() : null;
            var lines = new List<string>();
            if (c.Detail.ValueKind == JsonValueKind.Object && c.Detail.TryGetProperty("changes", out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                foreach (var ch in arr.EnumerateArray())
                {
                    var key = ch.TryGetProperty("key", out var k) ? k.GetString() ?? "" : "";
                    var label = _fields.FirstOrDefault(f => f.Key == key)?.Label ?? key;
                    lines.Add($"{label}：{Show(ch, "from")} → {Show(ch, "to")}");
                }
            }
            var who = via switch { "desktop" => "桌面应用", "panel" => "网页面板", "cli" => "命令行", null => null, _ => via };
            _changes.Children.Add(Ui.Split(Ui.Text(string.Join("；", lines), null, select: true), Ui.Caption(Ui.Meta(Fmt.Clock(c.Ts), who is null ? null : $"来自{who}"), wrap: false)));
        }
    }

    private static string Show(JsonElement change, string prop)
    {
        if (!change.TryGetProperty(prop, out var v)) return "—";
        return v.ValueKind switch
        {
            JsonValueKind.String => v.GetString() is { Length: > 0 } s ? s : "（空）",
            JsonValueKind.True => "开",
            JsonValueKind.False => "关",
            JsonValueKind.Null => "—",
            _ => v.GetRawText(),
        };
    }

    // ---------------- 数据目录、Node、Chorus ----------------

    private void RenderData(SettingsView? s)
    {
        Add(Ui.SectionHeader("数据和程序位置"));
        var open = new Button { Content = "打开" };
        open.Click += (_, _) => Terminal.OpenFolder(Svc.Home);
        var change = new Button { Content = "换一个…" };
        change.Click += async (_, _) =>
        {
            var picker = new FolderPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeFilter.Add("*");
            InitializeWithWindow.Initialize(picker, App.Instance.Window!.Hwnd);
            var folder = await picker.PickSingleFolderAsync();
            if (folder is null) return;
            Local.Home = folder.Path;
            Local.Save();
            await Reconnect();
        };
        var buttons = Ui.H(8, open, change);
        if (Local.Home is not null)
        {
            var reset = new Button { Content = "用默认的" };
            reset.Click += async (_, _) =>
            {
                Local.Home = null;
                Local.Save();
                await Reconnect();
            };
            buttons.Children.Add(reset);
        }
        var usage = s is null ? null : $"数据库 {Fmt.Bytes(s.Storage.DbBytes)} · 日志 {Fmt.Bytes(s.Storage.LogsBytes)} · worktree {s.Storage.Worktrees} 个";
        var home = Ui.Text(Svc.Home, "CaptionSecondary", select: true);
        Add(Ui.Group(
            Setting("", "数据目录", usage, buttons, home),
            Location("", "Node.js", Svc.NodePath, Svc.Ready?.NodeVersion, Local.NodePath is not null, ".exe", p => Local.NodePath = p),
            Location("", "Chorus", Svc.CliPath, Svc.Ready?.Version is { } v ? $"版本 {v}" : null, Local.CliScript is not null, ".js", p => Local.CliScript = p)));
    }

    private async Task Reconnect()
    {
        Svc.Restart();
        await Task.Delay(800);
        await Refresh(force: true);
    }

    private FrameworkElement Location(string glyph, string name, string? path, string? version, bool manual, string ext, Action<string?> set)
    {
        var pick = new Button { Content = "选择…" };
        pick.Click += async (_, _) =>
        {
            var picker = new FileOpenPicker();
            picker.FileTypeFilter.Add(ext);
            InitializeWithWindow.Initialize(picker, App.Instance.Window!.Hwnd);
            var file = await picker.PickSingleFileAsync();
            if (file is null) return;
            set(file.Path);
            Local.Save();
            await Reconnect();
        };
        var buttons = Ui.H(8, pick);
        if (manual)
        {
            var auto = new Button { Content = "自动找" };
            auto.Click += async (_, _) =>
            {
                set(null);
                Local.Save();
                await Reconnect();
            };
            buttons.Children.Add(auto);
        }
        var where = Ui.Text(path ?? "没找到", "CaptionSecondary", select: true);
        return Setting(glyph, name, Ui.Meta(version, manual ? "手动指定" : "自动找到"), buttons, where);
    }

    // ---------------- 各家 CLI ----------------

    private void RenderAgents(SettingsView s)
    {
        Add(Ui.SectionHeader("各家 Agent 的 CLI"));
        var rows = new List<UIElement>();
        foreach (var a in s.Adapters)
        {
            var caps = Ui.H(6);
            void Cap(bool on, string label)
            {
                if (on) caps.Children.Add(Ui.Badge(label, Tone.Neutral));
            }
            Cap(a.Capabilities.Observable, "可观察");
            Cap(a.Capabilities.Askable, "可追问");
            Cap(a.Capabilities.Approvable, "可审批");
            Cap(a.Capabilities.Interruptible, "可中断");
            Cap(a.Capabilities.Resumable, "可续会话");
            var head = Ui.Line(8, 2, Ui.Dot(a.Available ? Tone.Success : Tone.Neutral), Ui.Strong(Fmt.Vendor(a.Vendor), wrap: false), Ui.Caption(a.Available ? a.Version ?? "版本未知" : "没找到", wrap: false));
            rows.Add(Ui.Row(Ui.V(4, Ui.Split(head, caps), Ui.Caption(a.Bin))));
        }
        Add(Ui.Group(rows));
    }

    // ---------------- 关于 ----------------

    private void RenderAbout(SettingsView? s)
    {
        Add(Ui.SectionHeader("关于"));
        // 测试版的后缀（-beta.2）只写在这一项里；加号后面是提交号，不显示
        var version = typeof(App).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0];
        var logo = new Image { Source = new BitmapImage(new Uri(Path.Combine(AppContext.BaseDirectory, "Assets", "Chorus.png"))), Width = 40, Height = 40 };
        var intro = Ui.V(4,
            Ui.Strong($"Chorus 桌面应用 {version}"),
            Ui.Note("跨厂商 Agent 协作的极薄状态与交接核心。这个小窗口只用来看状态、看历史、改设置；批准、派遣这类动手的事，都回到终端里由人亲手做。"),
            Ui.Caption(Ui.Meta(Svc.Ready is { } r ? $"Chorus {r.Version}（协议 {r.Protocol}）" : "没连上 Chorus", "AGPL-3.0-only", $"应用设置在 {Path.Combine(AppSettings.Dir, "desktop.json")}")));
        var rows = new List<UIElement> { Ui.Row(Ui.WithIcon(logo, intro, 16)) };
        if (s is not null)
        {
            var rules = Ui.V(24);
            foreach (var rule in s.Locked) rules.Children.Add(Ui.V(4, Ui.Strong(rule.Title), Ui.Note(rule.Detail)));
            rows.Add(Ui.Row(Ui.Expander("rules", "安全底线（固定的，这里改不了）", rules, Expanded)));
        }
        Add(Ui.Group(rows));
    }
}
