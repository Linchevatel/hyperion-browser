!macro customInstall
  ; Allow Windows AppContainer sandbox (NetworkService / MediaFoundation) to read & execute bundled Chromium
  ; even when installed per-user under %LOCALAPPDATA%\Programs where ALL APPLICATION PACKAGES lacks inherited RX.
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR\resources\chrome" /grant "*S-1-15-2-1:(OI)(CI)RX" /T /Q'
  nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR\resources\fonts" /grant "*S-1-15-2-1:(OI)(CI)RX" /T /Q'
!macroend
