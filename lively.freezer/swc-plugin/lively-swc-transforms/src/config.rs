use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LivelyTransformConfig {
    /// The name of the object to capture variables to (default: "__varRecorder__")
    #[serde(default = "default_capture_obj")]
    pub capture_obj: String,

    /// Optional wrapper function for declarations in resurrection builds
    #[serde(default)]
    pub declaration_wrapper: Option<String>,

    /// Configuration for class-to-function transformation
    #[serde(default)]
    pub class_to_function: Option<ClassToFunctionConfig>,

    /// List of global identifiers to exclude from capturing
    #[serde(default)]
    pub exclude: Vec<String>,

    /// Whether to capture imports in the scope recorder
    #[serde(default = "default_true")]
    pub capture_imports: bool,

    /// Whether scope capture should rewrite mixed default + named imports
    /// through a temporary default binding. This is needed for SWC's SystemJS
    /// module transform, but Rollup freezer builds must keep the original
    /// import binding graph intact.
    #[serde(default = "default_true")]
    pub rewrite_mixed_default_imports: bool,

    /// Whether this is a resurrection build (enables special transforms)
    #[serde(default)]
    pub resurrection: bool,

    /// The current module ID/path
    #[serde(default)]
    pub module_id: String,

    /// The module name that component metadata records, such as `lively.ide/js/debugger/ui.cp.js`
    /// for a module loaded from `http://localhost:9011/lively.ide/js/debugger/ui.cp.js`; the module
    /// ID when absent.
    #[serde(default)]
    pub component_module_id: Option<String>,

    /// Expression string used by legacy transforms as the current module accessor.
    #[serde(default)]
    pub current_module_accessor: Option<String>,

    /// Identifier used for the embedded original module source.
    #[serde(default)]
    pub source_accessor_name: Option<String>,

    /// Original module source, embedded into source metadata when present.
    #[serde(default)]
    pub original_source: Option<String>,

    /// Package name for class metadata
    #[serde(default)]
    pub package_name: Option<String>,

    /// Package version for class metadata
    #[serde(default)]
    pub package_version: Option<String>,

    /// Whether to enable component descriptor wrapping
    #[serde(default = "default_true")]
    pub enable_component_transform: bool,

    /// Whether to enable namespace transforms
    #[serde(default = "default_true")]
    pub enable_namespace_transform: bool,

    /// Whether to enable dynamic import transforms
    #[serde(default = "default_true")]
    pub enable_dynamic_import_transform: bool,

    /// Whether to enable SystemJS register rewriting
    #[serde(default)]
    pub enable_systemjs_transform: bool,

    /// Whether to split export variable declarations
    #[serde(default = "default_true")]
    pub enable_export_split: bool,

    /// Whether to enable scope capturing (default: true).
    /// Set to false for lightweight transforms that only need
    /// dynamic import rewriting without scope capture overhead.
    #[serde(default = "default_true")]
    pub enable_scope_capture: bool,

    /// Resolved import source -> normalized module id
    #[serde(default)]
    pub resolved_imports: HashMap<String, String>,

    /// Optional module hash code for resurrection builds.
    /// When set, emits `__varRecorder__.__module_hash__ = <hash>` after the recorder init.
    #[serde(default)]
    pub module_hash: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassToFunctionConfig {
    /// The object that holds the class (e.g., "__varRecorder__")
    pub class_holder: String,

    /// The function name for initialization (e.g., "initializeES6ClassForLively")
    pub function_node: String,

    /// Expression to access current module metadata
    pub current_module_accessor: String,

    /// Identifier used for the embedded original module source.
    #[serde(default)]
    pub source_accessor_name: Option<String>,
}

impl Default for LivelyTransformConfig {
    fn default() -> Self {
        Self {
            capture_obj: default_capture_obj(),
            declaration_wrapper: None,
            class_to_function: None,
            exclude: vec![
                // Common globals
                "console".to_string(),
                "window".to_string(),
                "document".to_string(),
                "global".to_string(),
                "globalThis".to_string(),
                "self".to_string(),
                "lively".to_string(),
                "process".to_string(),
                "Buffer".to_string(),
                "System".to_string(),
                "__contextModule__".to_string(),
                // Standard built-ins
                "Object".to_string(),
                "Array".to_string(),
                "Function".to_string(),
                "String".to_string(),
                "Number".to_string(),
                "Boolean".to_string(),
                "Symbol".to_string(),
                "Date".to_string(),
                "Math".to_string(),
                "JSON".to_string(),
                "Promise".to_string(),
                "RegExp".to_string(),
                "Error".to_string(),
                "Map".to_string(),
                "Set".to_string(),
                "WeakMap".to_string(),
                "WeakSet".to_string(),
                "Proxy".to_string(),
                "Reflect".to_string(),
                "undefined".to_string(),
                "NaN".to_string(),
                "Infinity".to_string(),
            ],
            capture_imports: true,
            rewrite_mixed_default_imports: true,
            resurrection: false,
            module_id: String::new(),
            component_module_id: None,
            current_module_accessor: None,
            source_accessor_name: None,
            original_source: None,
            package_name: None,
            package_version: None,
            enable_component_transform: true,
            enable_namespace_transform: true,
            enable_dynamic_import_transform: true,
            enable_systemjs_transform: false,
            enable_export_split: true,
            enable_scope_capture: true,
            resolved_imports: HashMap::new(),
            module_hash: None,
        }
    }
}

fn default_capture_obj() -> String {
    "__varRecorder__".to_string()
}

fn default_true() -> bool {
    true
}

impl LivelyTransformConfig {
    /// Check if an identifier should be excluded from capturing
    pub fn is_excluded(&self, name: &str) -> bool {
        self.exclude.iter().any(|e| e == name)
    }
}
