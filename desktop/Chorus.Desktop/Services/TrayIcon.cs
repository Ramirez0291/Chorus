using System.Runtime.InteropServices;

namespace Chorus.Desktop.Services;

internal sealed record TrayMenuItem(string Text, Action? OnClick = null, bool Checked = false, bool Enabled = true, bool IsDefault = false)
{
    public static readonly TrayMenuItem Separator = new("-");
    public bool IsSeparator => Text == "-";
}

// 通知区域（托盘）图标。用一个不显示的顶层窗口收消息：资源管理器重启时广播 TaskbarCreated，
// 只有顶层窗口收得到，收到就把图标重新加回去。
internal sealed class TrayIcon : IDisposable
{
    private const uint CallbackMessage = Native.WM_APP + 1;
    private const string ClassName = "ChorusDesktopTrayWindow";

    private readonly Native.WndProc _proc; // 委托要一直留着，不然会被回收
    private readonly IntPtr _hwnd;
    private readonly uint _taskbarCreated;
    private readonly string _normalPath;
    private readonly string _attentionPath;
    private IntPtr _iconNormal;
    private IntPtr _iconAttention;
    private bool _attention;
    private string _tip = "Chorus";
    private bool _disposed;

    /// <summary>左键单击或键盘选中图标</summary>
    public event Action? Activated;

    /// <summary>右键时现取菜单项，勾选状态总是最新的</summary>
    public Func<IReadOnlyList<TrayMenuItem>>? MenuProvider { get; set; }

    public TrayIcon(string normalIconPath, string attentionIconPath)
    {
        _normalPath = normalIconPath;
        _attentionPath = attentionIconPath;
        _proc = WndProc;
        var hInstance = Native.GetModuleHandleW(null);
        var wc = new Native.WNDCLASSEXW
        {
            cbSize = (uint)Marshal.SizeOf<Native.WNDCLASSEXW>(),
            lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_proc),
            hInstance = hInstance,
            lpszClassName = ClassName,
        };
        Native.RegisterClassExW(ref wc); // 已注册过（ERROR_CLASS_ALREADY_EXISTS）也没关系
        _hwnd = Native.CreateWindowExW(0, ClassName, "Chorus", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, hInstance, IntPtr.Zero);
        _taskbarCreated = Native.RegisterWindowMessageW("TaskbarCreated");
        LoadIcons();
        Add();
    }

    public void Update(string tip, bool attention)
    {
        _tip = tip.Length > 127 ? tip[..127] : tip;
        _attention = attention;
        var data = Data(Native.NIF_ICON | Native.NIF_TIP | Native.NIF_SHOWTIP);
        Native.Shell_NotifyIconW(Native.NIM_MODIFY, ref data);
    }

    private void LoadIcons()
    {
        var dpi = Native.GetDpiForSystem();
        var size = Native.GetSystemMetricsForDpi(Native.SM_CXSMICON, dpi);
        if (size <= 0) size = 16;
        _iconNormal = Native.LoadImageW(IntPtr.Zero, _normalPath, Native.IMAGE_ICON, size, size, Native.LR_LOADFROMFILE);
        _iconAttention = Native.LoadImageW(IntPtr.Zero, _attentionPath, Native.IMAGE_ICON, size, size, Native.LR_LOADFROMFILE);
    }

    private Native.NOTIFYICONDATAW Data(uint flags) => new()
    {
        cbSize = (uint)Marshal.SizeOf<Native.NOTIFYICONDATAW>(),
        hWnd = _hwnd,
        uID = 1,
        uFlags = flags,
        uCallbackMessage = CallbackMessage,
        hIcon = _attention && _iconAttention != IntPtr.Zero ? _iconAttention : _iconNormal,
        szTip = _tip,
        szInfo = "",
        szInfoTitle = "",
    };

    private void Add()
    {
        var data = Data(Native.NIF_MESSAGE | Native.NIF_ICON | Native.NIF_TIP | Native.NIF_SHOWTIP);
        Native.Shell_NotifyIconW(Native.NIM_ADD, ref data);
        data.uVersion = Native.NOTIFYICON_VERSION_4;
        Native.Shell_NotifyIconW(Native.NIM_SETVERSION, ref data);
    }

    private IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == CallbackMessage)
        {
            var ev = (int)((long)lParam & 0xFFFF);
            switch (ev)
            {
                case Native.NIN_SELECT:
                case Native.NIN_KEYSELECT:
                    Activated?.Invoke();
                    break;
                case Native.WM_CONTEXTMENU:
                    ShowMenu();
                    break;
            }
            return IntPtr.Zero;
        }
        if (_taskbarCreated != 0 && msg == _taskbarCreated)
        {
            // 资源管理器重启了：图标要重新加
            LoadIcons();
            Add();
            return IntPtr.Zero;
        }
        return Native.DefWindowProcW(hWnd, msg, wParam, lParam);
    }

    private void ShowMenu()
    {
        var items = MenuProvider?.Invoke();
        if (items is null || items.Count == 0) return;
        var menu = Native.CreatePopupMenu();
        try
        {
            for (var i = 0; i < items.Count; i++)
            {
                var it = items[i];
                if (it.IsSeparator)
                {
                    Native.AppendMenuW(menu, Native.MF_SEPARATOR, UIntPtr.Zero, null);
                    continue;
                }
                var flags = Native.MF_STRING | (it.Checked ? Native.MF_CHECKED : 0) | (it.Enabled ? 0 : Native.MF_GRAYED);
                Native.AppendMenuW(menu, flags, (UIntPtr)(uint)(i + 1), it.Text);
                if (it.IsDefault) Native.SetMenuDefaultItem(menu, (uint)(i + 1), 0);
            }
            Native.GetCursorPos(out var pt);
            // 菜单弹出前要把隐藏窗口设成前台，点别处时菜单才会自己收起
            Native.SetForegroundWindow(_hwnd);
            var cmd = Native.TrackPopupMenuEx(menu, Native.TPM_RETURNCMD | Native.TPM_RIGHTBUTTON | Native.TPM_BOTTOMALIGN, pt.X, pt.Y, _hwnd, IntPtr.Zero);
            Native.PostMessageW(_hwnd, Native.WM_NULL, IntPtr.Zero, IntPtr.Zero);
            if (cmd > 0 && cmd <= items.Count) items[cmd - 1].OnClick?.Invoke();
        }
        finally
        {
            Native.DestroyMenu(menu);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        var data = Data(0);
        Native.Shell_NotifyIconW(Native.NIM_DELETE, ref data);
        if (_iconNormal != IntPtr.Zero) Native.DestroyIcon(_iconNormal);
        if (_iconAttention != IntPtr.Zero) Native.DestroyIcon(_iconAttention);
        Native.DestroyWindow(_hwnd);
    }
}
