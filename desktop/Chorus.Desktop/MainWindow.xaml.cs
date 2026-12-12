using Chorus.Desktop.Models;
using Chorus.Desktop.Pages;
using Chorus.Desktop.Services;
using Microsoft.UI;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Foundation;
using Windows.Graphics;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;
using Microsoft.UI.Xaml.Media.Imaging;
using System.Runtime.InteropServices.WindowsRuntime;
using WinRT.Interop;

namespace Chorus.Desktop;

public sealed partial class MainWindow : Window
{
    internal Navigator Navigator { get; }
    private readonly Dictionary<string, PageBase> _roots = new();
    private readonly Dictionary<string, Button> _tabs = new();
    private readonly InfoBadge _badge = new() { Visibility = Visibility.Collapsed, Margin = new Thickness(6, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
    private readonly DispatcherTimer _statusTimer = new() { Interval = TimeSpan.FromSeconds(45) };
    private bool _refreshingStatusBar;
    private int _loadingRetries;
    private ProviderQuotasView? _lastQuotas;
    private bool _compactStatusBar;
    private bool _xamlRootHooked;

    public IntPtr Hwnd { get; }

    public MainWindow()
    {
        InitializeComponent();
        Title = "Chorus";
        Hwnd = WindowNative.GetWindowHandle(this);

        ExtendsContentIntoTitleBar = true;
        SetTitleBar(AppTitleBar);
        AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Standard;
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "Chorus.ico"));

        // 宽敞的三栏桌面工作台：默认 1160×720，最小 780×520（兼容窄屏 926×633）
        var scale = Native.GetDpiForWindow(Hwnd) / 96.0;
        if (AppWindow.Presenter is OverlappedPresenter op)
        {
            op.PreferredMinimumWidth = (int)(780 * scale);
            op.PreferredMinimumHeight = (int)(520 * scale);
        }
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var w = Math.Min((int)(1160 * scale), area.Width - 40);
        var h = Math.Min((int)(720 * scale), area.Height - 40);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h));

        Navigator = new Navigator(PageHost);
        foreach (var (label, tag) in new[] { ("复盘", "history"), ("工作台", "workspace"), ("记忆", "memory"), ("人格", "personas"), ("用量与分配", "usage") })
        {
            var text = new TextBlock { Text = label, VerticalAlignment = VerticalAlignment.Center };
            var content = new StackPanel { Orientation = Orientation.Horizontal };
            content.Children.Add(text);
            if (tag == "workspace") content.Children.Add(_badge);
            var b = new Button { Content = content, Style = Ui.S("TabButtonStyle") };
            b.Click += (_, _) => GoTo(tag);
            _tabs[tag] = b;
            Tabs.Children.Add(b);
        }
        _badge.Style = Ui.S("CriticalValueInfoBadgeStyle");

        NewTaskButton.Click += async (_, _) =>
        {
            GoTo("workspace");
            if (RootPage("workspace") is WorkspacePage wp) await wp.OpenNewTaskDialogAsync();
        };
        ToolTipService.SetToolTip(NewTaskButton, "新建 Chorus 跨 Agent 协作任务");

        RefreshButton.Click += (_, _) =>
        {
            _ = Navigator.Current?.Refresh(force: true);
            RefreshStatusBar(force: true);
        };
        ToolTipService.SetToolTip(RefreshButton, "刷新当前视图与三端额度");
        PinButton.Click += (_, _) =>
        {
            if (AppWindow.Presenter is OverlappedPresenter p) p.IsAlwaysOnTop = PinButton.IsChecked == true;
            ToolTipService.SetToolTip(PinButton, PinButton.IsChecked == true ? "取消置顶" : "置顶：总在最前面");
        };
        ToolTipService.SetToolTip(PinButton, "置顶：总在最前面");
        SettingsButton.Click += (_, _) => GoTo("settings");
        ToolTipService.SetToolTip(SettingsButton, "设置");
        StatusButton.Click += (_, _) => GoTo("settings");

        GoTo("history");

        // 标题栏里的标签和按钮要能点：把它们的位置从拖动区里挖出来
        Tabs.SizeChanged += (_, _) => UpdateTitleBarRegions();
        Tools.SizeChanged += (_, _) => UpdateTitleBarRegions();
        Root.SizeChanged += (_, e) =>
        {
            UpdateResponsiveChrome(e.NewSize.Width);
            UpdateTitleBarRegions();
        };
        Root.Loaded += (_, _) =>
        {
            if (!_xamlRootHooked && Root.XamlRoot is not null)
            {
                _xamlRootHooked = true;
                Root.XamlRoot.Changed += (_, _) =>
                {
                    SyncMinWindowSize();
                    UpdateTitleBarRegions();
                };
            }
            SyncMinWindowSize();
            UpdateResponsiveChrome(Root.ActualWidth);
            UpdateTitleBarRegions();
            RefreshStatusBar();
            _statusTimer.Start();
        };

        _statusTimer.Tick += (_, _) =>
        {
            if (AppWindow.IsVisible) RefreshStatusBar();
        };

        AppWindow.Closing += (_, args) => App.Instance.OnWindowClosing(args);
        AppWindow.Changed += (_, args) =>
        {
            if (args.DidVisibilityChange && _roots.TryGetValue("workspace", out var page) && page is WorkspacePage wp)
                wp.OnWindowVisibilityChanged(AppWindow.IsVisible);
        };
        Closed += (_, _) =>
        {
            if (_roots.TryGetValue("workspace", out var page) && page is WorkspacePage wp)
                wp.DisposeFlowHost();
        };
        Activated += (_, args) =>
        {
            if (args.WindowActivationState != WindowActivationState.Deactivated)
            {
                Navigator.Current?.OnShown();
                RefreshStatusBar();
            }
        };

        ChorusService.Instance.StateChanged += () =>
        {
            UpdateLink();
            if (ChorusService.Instance.State == LinkState.Connected) RefreshStatusBar();
        };
        ChorusService.Instance.DataChanged += OnDataChanged;
        App.Instance.ThemeChanged += ApplyTheme;
        ApplyTheme();
        UpdateLink();
    }

    private void SyncMinWindowSize()
    {
        var scale = Root.XamlRoot?.RasterizationScale ?? (Native.GetDpiForWindow(Hwnd) / 96.0);
        if (AppWindow.Presenter is OverlappedPresenter op)
        {
            op.PreferredMinimumWidth = (int)Math.Round(780 * scale);
            op.PreferredMinimumHeight = (int)Math.Round(520 * scale);
        }
    }

    private void UpdateResponsiveChrome(double width)
    {
        if (width <= 0) return;
        var narrowTitle = width < 960;
        NewTaskLabel.Visibility = narrowTitle ? Visibility.Collapsed : Visibility.Visible;
        NewTaskButton.Padding = narrowTitle ? new Thickness(7, 4, 7, 4) : new Thickness(9, 4, 9, 4);
        StatusText.MaxWidth = narrowTitle ? 80 : 150;
        foreach (var b in _tabs.Values)
            b.Padding = narrowTitle ? new Thickness(8, 5, 8, 5) : new Thickness(11, 5, 11, 5);

        var compactStatus = width < 920;
        if (compactStatus != _compactStatusBar)
        {
            _compactStatusBar = compactStatus;
            if (_lastQuotas is not null) RenderStatusBar(_lastQuotas);
        }
    }

    private void UpdateTitleBarRegions()
    {
        if (Root.XamlRoot is null) return;
        var scale = Root.XamlRoot.RasterizationScale;
        CaptionSpace.Width = new GridLength(AppWindow.TitleBar.RightInset / scale);
        RectInt32 Rect(FrameworkElement e)
        {
            var b = e.TransformToVisual(null).TransformBounds(new Rect(0, 0, e.ActualWidth, e.ActualHeight));
            return new RectInt32((int)Math.Round(b.X * scale), (int)Math.Round(b.Y * scale), (int)Math.Round(b.Width * scale), (int)Math.Round(b.Height * scale));
        }
        InputNonClientPointerSource.GetForWindowId(AppWindow.Id).SetRegionRects(NonClientRegionKind.Passthrough, [Rect(Tabs), Rect(Tools)]);
    }

    private PageBase RootPage(string tag)
    {
        var normalized = NormalizeTab(tag);
        if (_roots.TryGetValue(normalized, out var p)) return p;
        p = normalized switch
        {
            "memory" => new MemoryPage(),
            "personas" => new PersonasPage(),
            "history" => new HistoryPage(),
            "usage" => new UsagePage(),
            "settings" => new SettingsPage(),
            _ => new WorkspacePage(),
        };
        _roots[normalized] = p;
        return p;
    }

    private static string NormalizeTab(string tag) => tag switch
    {
        "overview" or "tasks" or "workspace" => "workspace",
        "memory" => "memory",
        "personas" or "persona" => "personas",
        "usage" => "usage",
        "history" => "history",
        "settings" => "settings",
        _ => "workspace",
    };

    /// <summary>切到某个标签（从托盘、通知跳过来也走这里）</summary>
    public void GoTo(string tag)
    {
        if (tag == "routes")
        {
            GoTo("usage");
            Navigator.Push(new ModelRoutesPage());
            return;
        }
        var normalized = NormalizeTab(tag);
        foreach (var (t, b) in _tabs) b.Style = Ui.S(t == normalized ? "TabButtonSelectedStyle" : "TabButtonStyle");
        SettingsButton.Style = Ui.S("ToolButtonStyle");
        if (normalized == "settings") SettingsButton.Background = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["SelectedSurfaceBrush"];
        else SettingsButton.ClearValue(Control.BackgroundProperty);
        Navigator.Reset(RootPage(normalized));
    }

    public void OpenTaskInWorkspace(string taskId)
    {
        GoTo("workspace");
        if (RootPage("workspace") is WorkspacePage wp) wp.SelectTask(taskId);
    }

    public void OpenProjectFlowInWorkspace(string? repoPathOrId, bool openFlow = true, int? days = null)
    {
        GoTo("workspace");
        if (RootPage("workspace") is WorkspacePage wp) wp.OpenProjectFlow(repoPathOrId, openFlow, days);
    }

    public Task<bool> CaptureFlowCanvasPngAsync(string filePath)
    {
        if (_roots.TryGetValue("workspace", out var page) && page is WorkspacePage wp)
            return wp.CaptureFlowPngAsync(filePath);
        return Task.FromResult(false);
    }

    public bool HasRenderedFlowGraph =>
        _roots.TryGetValue("workspace", out var page) && page is WorkspacePage wp && wp.HasRenderedFlowGraph;

    public void ResizeLogical(int width, int height)
    {
        var scale = Native.GetDpiForWindow(Hwnd) / 96.0;
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var w = Math.Min((int)(width * scale), area.Width - 20);
        var h = Math.Min((int)(height * scale), area.Height - 20);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h));
    }

    public async Task CaptureToPngAsync(string filePath)
    {
        var rtb = new RenderTargetBitmap();
        await rtb.RenderAsync(Root);
        var pixels = await rtb.GetPixelsAsync();
        var bytes = pixels.ToArray();
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(filePath))!);
        using var fs = File.Create(filePath);
        using var ras = fs.AsRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, ras);
        var dpi = (float)Native.GetDpiForWindow(Hwnd);
        encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied, (uint)rtb.PixelWidth, (uint)rtb.PixelHeight, dpi, dpi, bytes);
        await encoder.FlushAsync();
    }

    public void RefreshStatusBar(bool force = false) => _ = RefreshStatusBarAsync(force);

    private async Task RefreshStatusBarAsync(bool force)
    {
        if (_refreshingStatusBar || ChorusService.Instance.State != LinkState.Connected) return;
        _refreshingStatusBar = true;
        try
        {
            var data = await ChorusService.Instance.Call<ProviderQuotasView>("providerQuotas", new { force });
            RenderStatusBar(data);
        }
        catch
        {
            // 底部状态栏静默容错，不干扰主内容
        }
        finally
        {
            _refreshingStatusBar = false;
        }
    }

    private void RenderStatusBar(ProviderQuotasView data)
    {
        _lastQuotas = data;
        var compact = _compactStatusBar;
        QuotaStrip.Children.Clear();
        foreach (var p in data.Providers)
        {
            var top = p.Windows.OrderByDescending(w => w.UsedPercent).ThenBy(w => w.Minutes).FirstOrDefault();
            var chipContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = compact ? 5 : 6, VerticalAlignment = VerticalAlignment.Center };
            chipContent.Children.Add(Ui.VendorDot(p.Vendor, 7));
            chipContent.Children.Add(new TextBlock
            {
                Text = Fmt.VendorShort(p.Vendor),
                Style = Ui.S("CaptionSecondary"),
                VerticalAlignment = VerticalAlignment.Center,
            });
            if (top is not null)
            {
                var bar = Ui.QuotaBar(top.UsedPercent, p.Vendor, 5);
                if (bar is FrameworkElement fe) fe.Width = compact ? 24 : 38;
                chipContent.Children.Add(bar);

                var pctText = new TextBlock
                {
                    Text = $"{top.UsedPercent:0}%",
                    Style = Ui.S(top.UsedPercent >= 85 ? "ErrorText" : "CaptionTextBlockStyle"),
                    VerticalAlignment = VerticalAlignment.Center,
                };
                if (top.UsedPercent is >= 65 and < 85)
                    pctText.Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["QuotaWarnBrush"];
                chipContent.Children.Add(pctText);

                if (!compact)
                {
                    var reset = Fmt.ResetShort(top.ResetsAt);
                    if (!string.IsNullOrEmpty(reset))
                    {
                        chipContent.Children.Add(new TextBlock
                        {
                            Text = reset,
                            Style = Ui.S("CaptionTertiary"),
                            VerticalAlignment = VerticalAlignment.Center,
                        });
                    }
                }
            }
            else
            {
                chipContent.Children.Add(new TextBlock
                {
                    Text = p.Status == "loading" ? "…" : "—",
                    Style = Ui.S("CaptionTertiary"),
                    VerticalAlignment = VerticalAlignment.Center,
                });
            }

            var btn = new Button
            {
                Style = Ui.S("StatusChipButtonStyle"),
                Content = chipContent,
                Padding = compact ? new Thickness(5, 3, 5, 3) : new Thickness(7, 3, 7, 3),
            };
            btn.Click += (_, _) => GoTo("usage");
            var tip = top is null
                ? $"{Fmt.Vendor(p.Vendor)}：{p.Note ?? "暂无额度读数"}\n点击打开用量与分配"
                : string.Join("\n", p.Windows.Select(w => $"{UsagePage.QuotaWindowShort(w)}：已用 {w.UsedPercent:0.#}%" + (string.IsNullOrEmpty(w.ResetsAt) ? "" : $"（{Fmt.ResetShort(w.ResetsAt)} 后重置）"))) + "\n点击打开用量与分配";
            ToolTipService.SetToolTip(btn, tip);
            QuotaStrip.Children.Add(btn);
        }

        var refreshBtn = new Button
        {
            Style = Ui.S("StatusChipButtonStyle"),
            Content = Ui.Icon("\uE72C", "IconSecondary", 11),
            Padding = new Thickness(5, 3, 5, 3),
        };
        ToolTipService.SetToolTip(refreshBtn, "强制刷新三端实时额度");
        refreshBtn.Click += (_, _) => RefreshStatusBar(force: true);
        QuotaStrip.Children.Add(refreshBtn);

        // 右侧：当前三档位快捷芯片 + 运行中 worker 计数
        StatusRight.Children.Clear();
        var running = ChorusService.Instance.Latest?.Counts.Running ?? 0;
        if (running > 0)
        {
            var runChip = new Button
            {
                Style = Ui.S("StatusChipButtonStyle"),
                Content = Ui.H(5, Ui.Dot(Tone.Accent, 6), Ui.Caption($"{running} 运行中", wrap: false)),
                Padding = compact ? new Thickness(5, 3, 5, 3) : new Thickness(7, 3, 7, 3),
            };
            runChip.Click += (_, _) => GoTo("workspace");
            StatusRight.Children.Add(runChip);
        }

        if (data.Routing.Count > 0)
        {
            var summary = string.Join(" · ", new[] { "quick", "balanced", "deep" }
                .Where(data.Routing.ContainsKey)
                .Select(k => $"{Fmt.TierLabel(k)[0]}:{Fmt.VendorShort(data.Routing[k].Vendor)}"));
            var routeChip = new Button
            {
                Style = Ui.S("StatusChipButtonStyle"),
                Content = Ui.H(5, Ui.Icon("\uE9E9", "IconSecondary", 11), Ui.Caption(compact ? summary : $"档位 {summary}", wrap: false)),
                Padding = compact ? new Thickness(5, 3, 5, 3) : new Thickness(7, 3, 7, 3),
            };
            ToolTipService.SetToolTip(routeChip, "点击直接配置快速 / 常规 / 深入三档位模型分配");
            routeChip.Click += (_, _) => GoTo("routes");
            StatusRight.Children.Add(routeChip);
        }
        var anyLoading = data.Providers.Any(p => p.Status == "loading");
        if (anyLoading && _loadingRetries < 4)
        {
            _loadingRetries++;
            var retryTimer = DispatcherQueue.CreateTimer();
            retryTimer.Interval = TimeSpan.FromSeconds(3);
            retryTimer.IsRepeating = false;
            retryTimer.Tick += (_, _) => RefreshStatusBar();
            retryTimer.Start();
        }
        else if (!anyLoading)
        {
            _loadingRetries = 0;
        }
    }

    private void OnDataChanged(ChangedEvent ev)
    {
        var n = ev.Counts.Attention;
        _badge.Value = n;
        _badge.Visibility = n > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (AppWindow.IsVisible)
        {
            Navigator.Current?.OnDataChanged();
            RefreshStatusBar();
        }
    }

    private void UpdateLink()
    {
        var svc = ChorusService.Instance;
        switch (svc.State)
        {
            case LinkState.Connected:
                StatusDot.Style = Ui.S("DotSuccess");
                StatusText.Text = svc.Ready?.IsDefaultHome == true ? "已连接" : Path.GetFileName(Path.TrimEndingDirectorySeparator(svc.Home));
                ToolTipService.SetToolTip(StatusButton, $"已连接 Chorus · 数据目录 {svc.Home}");
                LinkBar.IsOpen = false;
                break;
            case LinkState.Starting:
                StatusDot.Style = Ui.S("DotNeutral");
                StatusText.Text = "连接中…";
                ToolTipService.SetToolTip(StatusButton, null);
                break;
            default:
                StatusDot.Style = Ui.S("DotCritical");
                StatusText.Text = "未连接";
                ToolTipService.SetToolTip(StatusButton, svc.Problem);
                LinkBar.Severity = InfoBarSeverity.Error;
                LinkBar.Title = svc.Problem ?? "连接断了";
                LinkBar.Message = svc.ProblemDetail ?? "";
                var retry = new Button { Content = "重试" };
                retry.Click += (_, _) => svc.Restart();
                LinkBar.ActionButton = retry;
                LinkBar.IsOpen = true;
                break;
        }
    }

    private void ApplyTheme()
    {
        var theme = App.Instance.Settings.Theme switch
        {
            "light" => ElementTheme.Light,
            "dark" => ElementTheme.Dark,
            _ => ElementTheme.Default,
        };
        Root.RequestedTheme = theme;
        var dark = theme == ElementTheme.Dark || (theme == ElementTheme.Default && Application.Current.RequestedTheme == ApplicationTheme.Dark);
        var tb = AppWindow.TitleBar;
        tb.ButtonBackgroundColor = Colors.Transparent;
        tb.ButtonInactiveBackgroundColor = Colors.Transparent;
        tb.ButtonForegroundColor = dark ? Colors.White : Colors.Black;
        tb.ButtonHoverForegroundColor = dark ? Colors.White : Colors.Black;
        tb.ButtonHoverBackgroundColor = dark ? Windows.UI.Color.FromArgb(0x18, 0xFF, 0xFF, 0xFF) : Windows.UI.Color.FromArgb(0x10, 0, 0, 0);
        tb.ButtonPressedBackgroundColor = dark ? Windows.UI.Color.FromArgb(0x10, 0xFF, 0xFF, 0xFF) : Windows.UI.Color.FromArgb(0x0A, 0, 0, 0);
        tb.ButtonInactiveForegroundColor = dark ? Windows.UI.Color.FromArgb(0x80, 0xFF, 0xFF, 0xFF) : Windows.UI.Color.FromArgb(0x80, 0, 0, 0);
    }
}

// 页面栈：标签页是根，点进详情页是往上压一层，页面左上角的返回键弹一层
internal sealed class Navigator(ContentControl host)
{
    private readonly List<PageBase> _stack = new();
    public PageBase? Current => _stack.Count > 0 ? _stack[^1] : null;
    public bool CanGoBack => _stack.Count > 1;

    public void Reset(PageBase root)
    {
        _stack.Clear();
        Push(root);
    }

    public void Push(PageBase page)
    {
        _stack.Add(page);
        Show(page);
    }

    public void Back()
    {
        if (!CanGoBack) return;
        _stack.RemoveAt(_stack.Count - 1);
        Show(_stack[^1]);
    }

    private void Show(PageBase page)
    {
        host.Content = page;
        page.SetBackVisible(CanGoBack);
        page.OnShown();
    }
}
