// Windows background actions for the authorized DSH window. No focus restoration,
// cross-process code, global focus lock, or replay after a message may have run.
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using DeepSeek.Cua.Protocol;
namespace DeepSeek.Cua.Windows;

internal static class BackgroundControl
{
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(nint h, StringBuilder name, int max);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(nint h);
    [DllImport("user32.dll")] static extern nint GetParent(nint h);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(nint h);
    [DllImport("user32.dll")] static extern nint GetDlgItem(nint parent, int id);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW")] static extern nint Send(nint h, uint msg, nuint w, nint l, uint flags, uint ms, out nuint result);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW", CharSet=CharSet.Unicode)] static extern nint Text(nint h, uint msg, nuint w, string value, uint flags, uint ms, out nuint result);

    static NativeFailure Unsupported() => new("UNSUPPORTED", "This control has no verified background action. No input sent. Stop rather than activating the window.");
    static NativeFailure Stale() => new("WINDOW_CHANGED", "The original control is no longer available. No input sent.");
    static NativeFailure Uncertain() => new("INPUT_UNAVAILABLE", "The control did not confirm delivery. Verify the result, never repeat the write.");
    static string Class(nint h) {
        var name = new StringBuilder(256);
        return h != 0 && GetClassName(h,name,256)>0 ? name.ToString() : "";
    }
    static bool Is(string name, string kind) =>
        name.Equals(kind,StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("WindowsForms10."+kind+".",StringComparison.OrdinalIgnoreCase);
    static void Verify(WindowState w, nint control, nint parent, string name, RequestContext context) {
        context.Check();
        DesktopSession.RequireInteractive();
        w.RequireControl();
        if (!w.IsCurrent || control==0 || parent==0 || !Win32.IsChild(w.Handle,control) ||
            Win32.GetAncestor(control,2)!=w.Handle || GetParent(control)!=parent || Class(control)!=name ||
            Win32.GetWindowThreadProcessId(control,out var pid)==0 || pid!=w.ProcessId ||
            Win32.GetWindowThreadProcessId(parent,out var owner)==0 || owner!=w.ProcessId ||
            !Win32.IsWindowVisible(control)) throw Stale();
        for (var cur=control; ;cur=GetParent(cur)) {
            if (cur==0 || !IsWindowEnabled(cur)) throw Stale();
            if (cur==w.Handle) break;
        }
        context.Check();
    }
    internal static Action? Button(WindowState w,nint h,RequestContext context,bool push=false) {
        var name=Class(h);
        if(!Is(name,"BUTTON")) return null;
        var type=(long)Win32.GetWindowLongPtr(h,-16)&15;
        // Only push/default/owner-drawn WinForms buttons. Native auto-check and
        // radio styles need a real state transition and are not push buttons.
        if(type!=0 && type!=1 && !(type==11 && name.StartsWith("WindowsForms10.",StringComparison.OrdinalIgnoreCase))) return null;
        var parent=GetParent(h);
        var id=GetDlgCtrlID(h);
        void CheckButton() {
            Verify(w,h,parent,name,context);
            if(id==0 || id==-1 || GetDlgCtrlID(h)!=id || GetDlgItem(parent,id)!=h ||
               ((long)Win32.GetWindowLongPtr(h,-16)&15)!=type) throw Stale();
        }
        CheckButton();
        return () => {
            CheckButton();
            // Owner-drawn WinForms radio/check controls ignore BN_CLICKED.
            // Send the pair to this child only. Never attach input queues or change focus.
            if (type==11 && !push) {
                if (w.PressedKeys.Count!=0 || w.MouseCapture!=null) throw Unsupported();
                var down=Send(h,0x100,0x20,0x390001,0x22,700,out _);
                if(!w.IsCurrent || !Win32.IsChild(w.Handle,h) || GetParent(h)!=parent ||
                    Win32.GetWindowThreadProcessId(h,out var idNow)==0 || idNow!=w.ProcessId || Class(h)!=name ||
                    GetDlgCtrlID(h)!=id || GetDlgItem(parent,id)!=h) throw Uncertain();
                // Balance only a delivered key. A timed-out action must never replay.
                if(down==0 || Send(h,0x101,0x20,unchecked((int)0xc0390001),0x22,700,out _)==0) throw Uncertain();
                return;
            }
            // WM_COMMAND / BN_CLICKED. Parent and full HWND identify the child.
            if(Send(parent,0x111,(nuint)(id&0xffff),h,0x22,1500,out _)==0) throw Uncertain();
        };
    }
    internal static Action? Invoke(ElementReference e,RequestContext context) {
        var item=e.Element;
        if (!context.Ax(()=>item.Current.IsEnabled)) throw Stale();
        var type=context.Ax(()=>item.Current.ControlType);
        var isButton=type==ControlType.Button;
        if (!isButton && type!=ControlType.RadioButton && type!=ControlType.CheckBox) return null;
        var h=(nint)context.Ax(()=>item.Current.NativeWindowHandle);
        if (!isButton && (!Is(Class(h),"BUTTON") || ((long)Win32.GetWindowLongPtr(h,-16)&15)!=11)) return null;
        return Button(e.Window,h,context,isButton);
    }
    internal static Action? SetValue(ElementReference e,string text,RequestContext context) {
        var item=e.Element;
        if (context.Ax(()=>item.Current.ControlType)!=ControlType.Edit) return null;
        var h=(nint)context.Ax(()=>item.Current.NativeWindowHandle);
        var name=Class(h);
        if (!Is(name,"EDIT")) return null;
        if (text.IndexOf('\0')!=-1 || context.Ax(()=>item.Current.IsPassword) || !context.Ax(()=>item.Current.IsEnabled))
            throw Unsupported();
        var parent=GetParent(h);
        return () => {
            Verify(e.Window,h,parent,name,context);
            // Never set a read-only, disabled, password or length-limited field outside its contract.
            if (((long)Win32.GetWindowLongPtr(h,-16)&0x820)!=0 ||
                Send(h,0xd2,0,0,0x22,400,out var password)==0 || password!=0 ||
                Send(h,0xd5,0,0,0x22,400,out var limit)==0 || (nuint)text.Length>limit)
                throw Unsupported();
            Verify(e.Window,h,parent,name,context);
            if (Text(h,0x000c,0,text,0x22,1500,out var set)==0 || set!=1) throw Uncertain();
        };
    }
}
