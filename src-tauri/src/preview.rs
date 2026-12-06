use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl};

use crate::security::validate_local_preview_url;

const PREVIEW_WEBVIEW_LABEL: &str = "macchiato-preview";

#[tauri::command]
pub fn open_preview_browser(
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    app: AppHandle,
) -> Result<String, String> {
    let validated_url = validate_local_preview_url(&url)?;

    if let Some(existing) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        existing
            .navigate(validated_url.clone())
            .map_err(|err| format!("Failed to navigate preview browser: {}", err))?;
        let _ = existing.set_position(LogicalPosition::new(x, y));
        let _ = existing.set_size(LogicalSize::new(width.max(100.0), height.max(100.0)));
        let _ = existing.show();
        return Ok(validated_url.to_string());
    }

    let main_window = app
        .get_window("main")
        .ok_or_else(|| "Main application window not found".to_string())?;

    let builder = WebviewBuilder::new(
        PREVIEW_WEBVIEW_LABEL,
        WebviewUrl::External(validated_url.clone()),
    )
    .devtools(true);

    main_window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(width.max(100.0), height.max(100.0)),
        )
        .map_err(|err| format!("Failed to create embedded preview browser: {}", err))?;

    Ok(validated_url.to_string())
}

#[tauri::command]
pub fn update_preview_bounds(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
    app: AppHandle,
) -> Result<(), String> {
    let Some(webview) = app.get_webview(PREVIEW_WEBVIEW_LABEL) else {
        return Ok(());
    };

    if visible && width >= 100.0 && height >= 100.0 {
        let _ = webview.set_position(LogicalPosition::new(x, y));
        let _ = webview.set_size(LogicalSize::new(width, height));
        let _ = webview.show();
    } else {
        let _ = webview.hide();
    }

    Ok(())
}

#[tauri::command]
pub fn reload_preview_browser(app: AppHandle) -> Result<(), String> {
    let Some(webview) = app.get_webview(PREVIEW_WEBVIEW_LABEL) else {
        return Ok(());
    };
    webview
        .eval("window.location.reload()")
        .map_err(|err| format!("Failed to reload preview browser: {}", err))
}

#[tauri::command]
pub fn open_preview_devtools(app: AppHandle) -> Result<(), String> {
    let Some(webview) = app.get_webview(PREVIEW_WEBVIEW_LABEL) else {
        return Err("Preview browser is not open".to_string());
    };
    webview.open_devtools();
    Ok(())
}

#[tauri::command]
pub fn close_preview_browser(app: AppHandle) -> Result<(), String> {
    if let Some(webview) = app.get_webview(PREVIEW_WEBVIEW_LABEL) {
        webview
            .close()
            .map_err(|err| format!("Failed to close preview browser: {}", err))?;
    }
    Ok(())
}
