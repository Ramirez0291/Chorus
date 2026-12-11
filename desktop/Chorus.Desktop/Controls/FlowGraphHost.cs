using System.Text.Json;
using Chorus.Desktop.Services;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.Web.WebView2.Core;
using Windows.Storage.Streams;
using Windows.UI;

namespace Chorus.Desktop.Controls;

// 纯离线 WebView2 交互式信息流图宿主：
// - 懒加载：仅当用户在项目视图切到「信息流图」时初始化；隐藏进托盘时自动挂起（TrySuspendAsync）降低占用。
// - 零网络端口：经 SetVirtualHostNameToFolderMapping 映射本地 Assets/flow 目录，并拦截一切外部网络请求。
// - 双向通信：仅走 PostWebMessageAsJson / WebMessageReceived。
internal sealed class FlowGraphHost : UserControl
{
    private const string VirtualHost = "flow.chorus.local";
    private const string VirtualOrigin = "https://flow.chorus.local/";

    private readonly Grid _root = new();
    private readonly Border _placeholder;
    private readonly TextBlock _placeholderText;
    private WebView2? _webView;
    private CoreWebView2? _core;
    private bool _initializing;
    private bool _ready;
    private bool _suspended;
    private bool _disposed;
    private bool _hasGraph;
    private string? _pendingGraphJson;
    private string? _pendingFocusNodeId;

    public event Action<string?>? NodeSelected;
    public event Action<string>? NodeOpenRequested;
    public event Action? RefreshRequested;
    public event Action<string>? ExportRequested;

    public bool IsReady => _ready && _core is not null && !_disposed;
    public bool HasRenderedGraph => _ready && _hasGraph && !_disposed;

    public FlowGraphHost()
    {
        _placeholderText = Ui.Caption("正在初始化离线信息流画布…");
        var placeholderBox = Ui.V(8,
            new ProgressRing { IsActive = true, Width = 28, Height = 28, HorizontalAlignment = HorizontalAlignment.Center },
            _placeholderText);
        placeholderBox.HorizontalAlignment = HorizontalAlignment.Center;
        placeholderBox.VerticalAlignment = VerticalAlignment.Center;
        _placeholder = new Border
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Stretch,
            Child = placeholderBox,
        };
        _root.Children.Add(_placeholder);
        Content = _root;

        ActualThemeChanged += (_, _) => SyncTheme();
        App.Instance.ThemeChanged += SyncTheme;
    }

    public async Task EnsureInitializedAsync()
    {
        if (_disposed) return;
        if (_core is not null)
        {
            if (_suspended) Resume();
            return;
        }
        if (_initializing) return;
        _initializing = true;

        try
        {
            var flowDir = Path.Combine(AppContext.BaseDirectory, "Assets", "flow");
            if (!File.Exists(Path.Combine(flowDir, "index.html")))
            {
                ShowError($"找不到信息流画布资源：{flowDir}");
                return;
            }

            var webView = new WebView2
            {
                HorizontalAlignment = HorizontalAlignment.Stretch,
                VerticalAlignment = VerticalAlignment.Stretch,
                DefaultBackgroundColor = ShellBgColor(),
                Visibility = Visibility.Collapsed,
            };
            _webView = webView;
            _root.Children.Insert(0, webView);

            var userData = Path.Combine(AppSettings.Dir, "WebView2");
            Directory.CreateDirectory(userData);
            var env = await CoreWebView2Environment.CreateWithOptionsAsync(null, userData, null);
            await webView.EnsureCoreWebView2Async(env);
            if (_disposed)
            {
                webView.Close();
                return;
            }

            var core = webView.CoreWebView2;
            _core = core;

            // 禁用浏览器壳默认热键与右键菜单，保持桌面端克制体验
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsPinchZoomEnabled = false;
#if !DEBUG
            core.Settings.AreDevToolsEnabled = false;
#endif

            // 严格离线隔离：只允许 https://flow.chorus.local/* 本地静态映射，拦截一切外部请求
            core.SetVirtualHostNameToFolderMapping(VirtualHost, flowDir, CoreWebView2HostResourceAccessKind.Allow);
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += (_, args) =>
            {
                var uri = args.Request.Uri ?? "";
                if (!uri.StartsWith(VirtualOrigin, StringComparison.OrdinalIgnoreCase) &&
                    !uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
                {
                    args.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked Offline", "");
                }
            };
            core.NavigationStarting += (_, args) =>
            {
                var uri = args.Uri ?? "";
                if (!uri.StartsWith(VirtualOrigin, StringComparison.OrdinalIgnoreCase))
                    args.Cancel = true;
            };
            core.NewWindowRequested += (_, args) => args.Handled = true;
            core.WebMessageReceived += OnWebMessageReceived;

            ApplyCoreTheme(core);
            core.Navigate(VirtualOrigin + "index.html");
        }
        catch (Exception ex)
        {
            Log.Error("WebView2 信息流画布初始化失败", ex);
            ShowError($"离线画布初始化失败：{ex.Message}\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime。");
        }
        finally
        {
            _initializing = false;
        }
    }

    public void PushGraphElement(JsonElement graphElement)
    {
        var raw = graphElement.GetRawText();
        PushGraphRawJson(raw);
    }

    public void PushGraphRawJson(string rawGraphJson)
    {
        _pendingGraphJson = rawGraphJson;
        if (!_ready || _core is null || _disposed) return;
        if (_suspended) Resume();
        try
        {
            // 直接拼装外层信封，避免大 JSON 二次反序列化开销
            _core.PostWebMessageAsJson("{\"type\":\"graph\",\"data\":" + rawGraphJson + "}");
            _hasGraph = true;
        }
        catch (Exception ex)
        {
            Log.Error("推送信息流图数据失败", ex);
        }
    }

    public void FocusNode(string nodeId)
    {
        _pendingFocusNodeId = nodeId;
        if (!_ready || _core is null || _disposed) return;
        PostObject(new { type = "focus", nodeId });
    }

    public void SelectNode(string? nodeId)
    {
        if (!_ready || _core is null || _disposed) return;
        PostObject(new { type = "select", nodeId });
    }

    public async Task SuspendAsync()
    {
        if (_core is null || _suspended || _disposed) return;
        try
        {
            if (_webView is not null) _webView.Visibility = Visibility.Collapsed;
            _suspended = await _core.TrySuspendAsync();
        }
        catch
        {
            // 挂起失败静默容错，不影响托盘隐藏
        }
    }

    public void Resume()
    {
        if (_core is null || _disposed) return;
        try
        {
            if (_suspended)
            {
                _core.Resume();
                _suspended = false;
            }
            if (_webView is not null && _ready) _webView.Visibility = Visibility.Visible;
            SyncTheme();
        }
        catch
        {
        }
    }

    public async Task<bool> CapturePreviewPngAsync(string filePath)
    {
        if (_core is null || !_ready || _disposed) return false;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(filePath))!);
            using var stream = new InMemoryRandomAccessStream();
            await _core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
            stream.Seek(0);
            using var reader = new DataReader(stream);
            var size = (uint)stream.Size;
            await reader.LoadAsync(size);
            var bytes = new byte[size];
            reader.ReadBytes(bytes);
            await File.WriteAllBytesAsync(filePath, bytes);
            return true;
        }
        catch (Exception ex)
        {
            Log.Error("WebView2 截图失败", ex);
            return false;
        }
    }

    public void DisposeHost()
    {
        if (_disposed) return;
        _disposed = true;
        App.Instance.ThemeChanged -= SyncTheme;
        if (_core is not null)
        {
            _core.WebMessageReceived -= OnWebMessageReceived;
            _core = null;
        }
        if (_webView is not null)
        {
            try { _webView.Close(); } catch { }
            _root.Children.Remove(_webView);
            _webView = null;
        }
    }

    private void OnWebMessageReceived(CoreWebView2 sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        try
        {
            using var doc = JsonDocument.Parse(args.WebMessageAsJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            var type = root.TryGetProperty("type", out var tProp) ? tProp.GetString() : null;
            switch (type)
            {
                case "ready":
                    _ready = true;
                    _placeholder.Visibility = Visibility.Collapsed;
                    if (_webView is not null) _webView.Visibility = Visibility.Visible;
                    SyncTheme();
                    if (_pendingGraphJson is not null) PushGraphRawJson(_pendingGraphJson);
                    if (_pendingFocusNodeId is not null)
                    {
                        var f = _pendingFocusNodeId;
                        _pendingFocusNodeId = null;
                        PostObject(new { type = "focus", nodeId = f });
                    }
                    break;
                case "select":
                    var selId = root.TryGetProperty("nodeId", out var sProp) && sProp.ValueKind == JsonValueKind.String
                        ? sProp.GetString()
                        : null;
                    NodeSelected?.Invoke(selId);
                    break;
                case "openNode":
                    var openId = root.TryGetProperty("nodeId", out var oProp) ? oProp.GetString() : null;
                    if (!string.IsNullOrEmpty(openId)) NodeOpenRequested?.Invoke(openId!);
                    break;
                case "refresh":
                    RefreshRequested?.Invoke();
                    break;
                case "export":
                    var fmt = root.TryGetProperty("format", out var fProp) ? fProp.GetString() : null;
                    if (fmt is "svg" or "html" or "mermaid" or "json") ExportRequested?.Invoke(fmt);
                    break;
            }
        }
        catch (Exception ex)
        {
            Log.Error("处理信息流画布消息出错", ex);
        }
    }

    private void SyncTheme()
    {
        if (_disposed) return;
        var dark = IsDarkTheme();
        if (_webView is not null) _webView.DefaultBackgroundColor = ShellBgColor();
        if (_core is not null) ApplyCoreTheme(_core);
        if (_ready && _core is not null && !_suspended)
            PostObject(new { type = "theme", mode = dark ? "dark" : "light" });
    }

    private void ApplyCoreTheme(CoreWebView2 core)
    {
        var dark = IsDarkTheme();
        core.Profile.PreferredColorScheme = dark
            ? CoreWebView2PreferredColorScheme.Dark
            : CoreWebView2PreferredColorScheme.Light;
    }

    private bool IsDarkTheme()
    {
        if (ActualTheme != ElementTheme.Default) return ActualTheme == ElementTheme.Dark;
        if (App.Instance.Window?.Content is FrameworkElement fe) return fe.ActualTheme == ElementTheme.Dark;
        return Application.Current.RequestedTheme == ApplicationTheme.Dark;
    }

    private Color ShellBgColor() => IsDarkTheme()
        ? Color.FromArgb(0xFF, 0x14, 0x15, 0x18)
        : Color.FromArgb(0xFF, 0xF6, 0xF7, 0xF9);

    private void PostObject(object payload)
    {
        if (_core is null || _disposed) return;
        try
        {
            _core.PostWebMessageAsJson(JsonSerializer.Serialize(payload, Json.Options));
        }
        catch
        {
        }
    }

    private void ShowError(string message)
    {
        var box = Ui.V(8,
            Ui.Icon("\uE783", "IconCaution", 24),
            Ui.Text(message, "CaptionSecondary", wrap: true));
        box.HorizontalAlignment = HorizontalAlignment.Center;
        box.VerticalAlignment = VerticalAlignment.Center;
        box.MaxWidth = 420;
        _placeholder.Visibility = Visibility.Visible;
        _placeholder.Child = box;
    }
}
