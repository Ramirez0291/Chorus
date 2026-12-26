using Chorus.Desktop.Models;
using Chorus.Desktop.Services;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Windows.AppLifecycle;
using Microsoft.Windows.AppNotifications;

namespace Chorus.Desktop;

// 应用的总调度：托盘、窗口、和 Chorus 的连接、系统通知。
// 关窗口只是藏到托盘；只有托盘菜单里的「退出」才真正退出。
public partial class App : Application
{
    public static App Instance => (App)Current;
    internal static DispatcherQueue? UI { get; private set; }

    internal AppSettings Settings { get; private set; } = new();
    internal MainWindow? Window { get; private set; }
    internal Notifier Notifier { get; } = new();
    internal ApprovalPopup Popup { get; } = new();
    internal event Action? ThemeChanged;

    private TrayIcon? _tray;
    private bool _exiting;

    public App()
    {
        InitializeComponent();
        UnhandledException += (_, e) =>
        {
            // 界面上的意外不该把常驻应用带崩：记下来，继续跑
            Log.Error("未处理的异常", e.Exception);
            e.Handled = true;
        };
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        UI = DispatcherQueue.GetForCurrentThread();
        Log.Info($"启动 {string.Join(' ', Program.Args)}");
        DispatcherShutdownMode = DispatcherShutdownMode.OnExplicitShutdown;
        Settings = AppSettings.Load();
        var argv = Program.Args;
        var background = argv.Contains("--background");
        var homeIndex = Array.IndexOf(argv, "--home");
        var homeOverride = homeIndex >= 0 && homeIndex + 1 < argv.Length ? argv[homeIndex + 1] : null;

        Native.AllowDarkMenus();
        var assets = Path.Combine(AppContext.BaseDirectory, "Assets");
        Notifier.Init(UI, Path.Combine(assets, "Chorus.png"));
        Notifier.Invoked += OnNotificationInvoked;

        Window = new MainWindow();
        _tray = new TrayIcon(Path.Combine(assets, "Chorus.ico"), Path.Combine(assets, "ChorusAttention.ico"));
        _tray.Activated += () => ShowMainWindow();
        _tray.MenuProvider = TrayMenu;

        var svc = ChorusService.Instance;
        svc.StateChanged += UpdateTray;
        svc.DataChanged += ev =>
        {
            UpdateTray();
            Notifier.OnChanged(ev, Settings, IsUserLooking(), Popup);
        };
        svc.Start(UI, Settings, homeOverride);

        // 应用没开着时点了通知：Windows 会带着通知的参数启动它
        var activation = AppInstance.GetCurrent().GetActivatedEventArgs();
        if (activation.Kind == ExtendedActivationKind.AppNotification && activation.Data is AppNotificationActivatedEventArgs n)
        {
            OnNotificationInvoked(new Dictionary<string, string>(n.Arguments));
        }
        else if (!background)
        {
            ShowMainWindow();
            OpenFromArgs(argv);
        }
        UpdateTray();
    }

    /// <summary>--tab overview|tasks|history|settings 切标签；--open d12 / t_xxx 直接打开派遣或任务；--project DIR 加 --flow 或 --changes 打开协作图或「改动」</summary>
    private void OpenFromArgs(IReadOnlyList<string> argv)
    {
        if (Window is null) return;
        string? screenshot = null;
        string? flowScreenshot = null;
        string? projectPath = null;
        var openFlow = argv.Contains("--flow");
        var openChanges = argv.Contains("--changes");
        for (var i = 0; i + 1 < argv.Count; i++)
        {
            var value = argv[i + 1];
            if (argv[i] == "--size")
            {
                var parts = value.Split('x', 'X');
                if (parts.Length == 2 && int.TryParse(parts[0], out var sw) && int.TryParse(parts[1], out var sh))
                    Window.ResizeLogical(sw, sh);
            }
            if (argv[i] == "--tab" && value is "workspace" or "overview" or "memory" or "personas" or "persona" or "usage" or "routes" or "tasks" or "history" or "settings") Window.GoTo(value);
            if (argv[i] == "--screenshot") screenshot = value;
            if (argv[i] == "--flow-screenshot") flowScreenshot = value;
            if (argv[i] == "--project") projectPath = value;
            if (argv[i] != "--open") continue;
            if (value.Length > 1 && value[0] == 'd' && long.TryParse(value[1..], out var id)) Window.Navigator.Push(new Pages.DispatchDetailPage(id));
            else if (value.StartsWith("t_", StringComparison.Ordinal)) Window.OpenTaskInWorkspace(value);
        }
        if (!string.IsNullOrWhiteSpace(projectPath) || openFlow || openChanges)
        {
            Window.OpenProjectFlowInWorkspace(projectPath, openFlow || !string.IsNullOrWhiteSpace(flowScreenshot), changes: openChanges);
        }
        if (!string.IsNullOrWhiteSpace(screenshot) || !string.IsNullOrWhiteSpace(flowScreenshot))
        {
            var outPath = screenshot;
            var flowPath = flowScreenshot;
            _ = Task.Run(async () =>
            {
                if (!string.IsNullOrWhiteSpace(flowPath))
                {
                    // 等画布收到真实数据并完成首次排版渲染（最多 20 秒）
                    var deadline = Environment.TickCount64 + 20_000;
                    while (Environment.TickCount64 < deadline)
                    {
                        var ready = false;
                        var tcs = new TaskCompletionSource<bool>();
                        UI?.TryEnqueue(() => { ready = Window?.HasRenderedCanvas == true; tcs.TrySetResult(ready); });
                        await tcs.Task;
                        if (ready) break;
                        await Task.Delay(350);
                    }
                    await Task.Delay(900);
                }
                else
                {
                    await Task.Delay(6200);
                    for (var n = 0; n < 50; n++)
                    {
                        var pending = new TaskCompletionSource<bool>();
                        if (UI?.TryEnqueue(() => pending.TrySetResult(Window?.Navigator.Current is Pages.HistoryPage { WeekPending: true })) != true ||
                            !await pending.Task) break;
                        await Task.Delay(300);
                    }
                    await Task.Delay(250);
                }
                UI?.TryEnqueue(async () =>
                {
                    try
                    {
                        if (!string.IsNullOrWhiteSpace(flowPath)) await Window.CaptureFlowCanvasPngAsync(flowPath);
                        if (!string.IsNullOrWhiteSpace(outPath)) await Window.CaptureToPngAsync(outPath);
                    }
                    catch (Exception ex) { Log.Error("截图失败", ex); }
                    finally { ExitApp(); }
                });
            });
        }
    }

    /// <summary>第二次启动被转交过来（双击图标、开始菜单），或者从通知激活</summary>
    internal void OnRedirected(AppActivationArguments args)
    {
        if (args.Kind == ExtendedActivationKind.AppNotification && args.Data is AppNotificationActivatedEventArgs n)
        {
            OnNotificationInvoked(new Dictionary<string, string>(n.Arguments));
            return;
        }
        var argv = args.Data is Windows.ApplicationModel.Activation.ILaunchActivatedEventArgs launch
            ? (launch.Arguments ?? "").Split(' ', StringSplitOptions.RemoveEmptyEntries)
            : [];
        if (argv.Contains("--background")) return;
        ShowMainWindow();
        OpenFromArgs(argv);
    }

    internal void ShowMainWindow(string? tab = null)
    {
        if (Window is null) return;
        if (tab is not null) Window.GoTo(tab);
        Window.AppWindow.Show();
        if (Window.AppWindow.Presenter is OverlappedPresenter p && p.State == OverlappedPresenterState.Minimized) p.Restore();
        Window.Activate();
        Native.SetForegroundWindow(Window.Hwnd);
    }

    private bool IsUserLooking() => Window is not null && Window.AppWindow.IsVisible && Native.GetForegroundWindow() == Window.Hwnd;

    internal void OnWindowClosing(AppWindowClosingEventArgs args)
    {
        if (_exiting) return;
        args.Cancel = true;
        if (!Settings.CloseToTray)
        {
            ExitApp();
            return;
        }
        Window?.AppWindow.Hide();
        if (!Settings.TrayHintShown)
        {
            Settings.TrayHintShown = true;
            Settings.Save();
            Notifier.ShowTrayHint(Settings);
        }
    }

    internal void ExitApp()
    {
        if (_exiting) return;
        _exiting = true;
        _tray?.Dispose();
        _tray = null;
        Popup.Destroy();
        ChorusService.Instance.Stop();
        Window?.Close();
        Exit();
    }

    internal void RaiseThemeChanged() => ThemeChanged?.Invoke();

    private IReadOnlyList<TrayMenuItem> TrayMenu()
    {
        var svc = ChorusService.Instance;
        var n = svc.Latest?.Counts.Attention ?? 0;
        var items = new List<TrayMenuItem> { new("打开 Chorus", () => ShowMainWindow(), IsDefault: true) };
        if (n > 0) items.Add(new($"有 {n} 件事等你处理", () => ShowMainWindow("overview")));
        items.Add(new("记忆库…", () => ShowMainWindow("memory")));
        items.Add(new("Agent 人格…", () => ShowMainWindow("personas")));
        items.Add(TrayMenuItem.Separator);
        items.Add(new("有事时通知我", () =>
        {
            Settings.Notify = !Settings.Notify;
            Settings.Save();
        }, Checked: Settings.Notify));
        items.Add(new("开机时启动", () =>
        {
            try
            {
                Autostart.Set(!Autostart.IsEnabled());
            }
            catch (Exception ex)
            {
                ShowMessage("没能改开机启动", ex.Message);
            }
        }, Checked: Autostart.IsEnabled()));
        items.Add(new("设置…", () => ShowMainWindow("settings")));
        items.Add(TrayMenuItem.Separator);
        items.Add(new("退出", ExitApp));
        return items;
    }

    private void UpdateTray()
    {
        if (_tray is null) return;
        var svc = ChorusService.Instance;
        var n = svc.Latest?.Counts.Attention ?? 0;
        var running = svc.Latest?.Counts.Running ?? 0;
        var tip = svc.State switch
        {
            LinkState.Failed => $"Chorus · {svc.Problem}",
            LinkState.Starting => "Chorus · 正在连接…",
            _ => n > 0 ? $"Chorus · {n} 件事等你处理" : "Chorus · 没有需要你处理的事",
        };
        if (svc.State == LinkState.Connected && running > 0) tip += $" · {running} 个在运行";
        _tray.Update(tip, attention: n > 0 || svc.State == LinkState.Failed);
    }

    private void OnNotificationInvoked(IDictionary<string, string> a)
    {
        a.TryGetValue("action", out var action);
        if ((action == "approve" || action == "deny") && a.TryGetValue("approval", out var id))
        {
            var err = Terminal.DecideApproval(action, id);
            if (err is not null) ShowMessage("没能打开终端", err);
            return;
        }
        ShowMainWindow("overview");
    }

    internal async void ShowMessage(string title, string text)
    {
        if (Window is null) return;
        if (!Window.AppWindow.IsVisible) ShowMainWindow();
        var dialog = new ContentDialog
        {
            Title = title,
            Content = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true },
            CloseButtonText = "好",
            XamlRoot = Window.Content.XamlRoot,
            RequestedTheme = ((FrameworkElement)Window.Content).ActualTheme,
        };
        try
        {
            await dialog.ShowAsync();
        }
        catch
        {
            // 同时只能开一个对话框：已经开着就算了
        }
    }
}
