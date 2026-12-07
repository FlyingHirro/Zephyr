' Double-click to start Zephyr with no console window (Windows).
'
' Starts the app that is already built. It does not rebuild: after changing
' the code, run Zephyr.bat once (it rebuilds, then launches). If the app has
' never been built, this opens Zephyr.bat in a visible window instead, so
' build errors stay readable.
Option Explicit

Dim fso, shell, here, exe, bat
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
exe = fso.BuildPath(here, "src-tauri\target\release\zephyr.exe")
bat = fso.BuildPath(here, "Zephyr.bat")

shell.CurrentDirectory = here
If fso.FileExists(exe) Then
    ' 1 = normal window, False = do not wait. The release exe is a GUI
    ' program, so no console appears.
    shell.Run Chr(34) & exe & Chr(34), 1, False
ElseIf fso.FileExists(bat) Then
    shell.Run Chr(34) & bat & Chr(34), 1, False
Else
    MsgBox "Zephyr is not built yet and Zephyr.bat is missing." & vbCrLf & _
           "Expected: " & exe, vbExclamation, "Zephyr"
End If
