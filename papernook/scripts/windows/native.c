// Windows filesystem operations used by Papernook's file-backed state.
// Built against the stable Node-API. No compiler is needed on readers' PCs.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <node_api.h>
#include <uv.h>
#include <stdlib.h>
#include <stdio.h>
#include <wchar.h>

static napi_value failure(napi_env env, const char *operation, DWORD code) {
    char message[192];
    snprintf(message, sizeof(message), "%s (Windows error %lu)", operation, (unsigned long)code);
    napi_throw_error(env, code == ERROR_LOCK_VIOLATION ? "EAGAIN" : "ERR_PAPERDESK_FILESYSTEM", message);
    return NULL;
}

static wchar_t *path_arg(napi_env env, napi_value arg) {
    size_t length = 0;
    if (napi_get_value_string_utf16(env, arg, NULL, 0, &length) != napi_ok || !length || length > 32767) {
        napi_throw_type_error(env, NULL, "Expected a Windows file path");
        return NULL;
    }
    wchar_t *path = calloc(length + 1, sizeof(wchar_t));
    if (!path) { napi_throw_error(env, NULL, "Out of memory"); return NULL; }
    size_t count;
    if (napi_get_value_string_utf16(env, arg, (char16_t *)path, length + 1, &count) != napi_ok || wcslen(path) != length) {
        free(path);
        napi_throw_type_error(env, NULL, "Invalid Windows file path");
        return NULL;
    }
    return path;
}

static napi_value undefined_value(napi_env env) {
    napi_value result;
    napi_get_undefined(env, &result);
    return result;
}

// Sidedoor only requests nonblocking shared or exclusive locks. The lock is
// tied to the actual open handle. Process exit and handle close release it.
static napi_value flock_file(napi_env env, napi_callback_info info) {
    napi_value args[2];
    size_t argc = 2;
    int fd, flags;
    napi_get_cb_info(env, info, &argc, args, NULL, NULL);
    if (argc != 2 || napi_get_value_int32(env, args[0], &fd) != napi_ok ||
        napi_get_value_int32(env, args[1], &flags) != napi_ok || (flags != 5 && flags != 6)) {
        napi_throw_type_error(env, NULL, "Expected a file descriptor and LOCK_SH|LOCK_NB or LOCK_EX|LOCK_NB");
        return NULL;
    }
    HANDLE file = uv_get_osfhandle(fd);
    if (file == INVALID_HANDLE_VALUE) return failure(env, "Invalid lock descriptor", ERROR_INVALID_HANDLE);
    OVERLAPPED region = {0};
    DWORD operation = LOCKFILE_FAIL_IMMEDIATELY | (flags == 6 ? LOCKFILE_EXCLUSIVE_LOCK : 0);
    if (!LockFileEx(file, operation, 0, 0xffff0000, 0, &region)) {
        DWORD error = GetLastError();
        DWORD bytes = 0;
        if (error != ERROR_IO_PENDING || !GetOverlappedResult(file, &region, &bytes, TRUE))
            return failure(env, "LockFileEx", error == ERROR_IO_PENDING ? GetLastError() : error);
    }
    return undefined_value(env);
}

static HANDLE open_path(const wchar_t *path, DWORD access) {
    return CreateFileW(path, access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                       NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
}

static napi_value sync_directory(napi_env env, napi_callback_info info) {
    napi_value arg;
    size_t argc = 1;
    napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
    wchar_t *path = argc == 1 ? path_arg(env, arg) : NULL;
    if (!path) return NULL;
    HANDLE file = open_path(path, GENERIC_WRITE | FILE_READ_ATTRIBUTES);
    DWORD error = file == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
    free(path);
    if (!error) {
        FILE_ATTRIBUTE_TAG_INFO attributes;
        if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes)))
            error = GetLastError();
        else if (!(attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
                 (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) error = ERROR_DIRECTORY;
        else if (!FlushFileBuffers(file)) error = GetLastError();
        CloseHandle(file);
    }
    return error ? failure(env, "Flush directory", error) : undefined_value(env);
}

static TOKEN_USER *process_user(void) {
    HANDLE token;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, NULL, 0, &size);
    TOKEN_USER *user = malloc(size);
    BOOL ok = user && GetTokenInformation(token, TokenUser, user, size, &size);
    CloseHandle(token);
    if (!ok) { free(user); return NULL; }
    return user;
}

static BOOL trusted_sid(PSID sid, PSID user) {
    return sid && (EqualSid(sid, user) || IsWellKnownSid(sid, WinLocalSystemSid) ||
                   IsWellKnownSid(sid, WinBuiltinAdministratorsSid));
}

// Equivalent of the upstream private file / directory check on NTFS. Reject
// reparse points, NULL DACLs and grants to principals outside the account,
// SYSTEM and local administrators. Read security through the open handle.
static BOOL private_handle(HANDLE file) {
    FILE_ATTRIBUTE_TAG_INFO attributes;
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes)) ||
        (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return FALSE;
    PSID owner = NULL;
    PACL acl = NULL;
    PSECURITY_DESCRIPTOR descriptor = NULL;
    DWORD error = GetSecurityInfo(file, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                                  &owner, NULL, &acl, NULL, &descriptor);
    if (error != ERROR_SUCCESS) return FALSE;
    TOKEN_USER *user = process_user();
    BOOL ok = user && acl && trusted_sid(owner, user->User.Sid);
    for (DWORD i = 0; ok && i < acl->AceCount; ++i) {
        ACE_HEADER *ace = NULL;
        if (!GetAce(acl, i, (void **)&ace)) { ok = FALSE; break; }
        if (ace->AceType == ACCESS_DENIED_ACE_TYPE) continue;
        if (ace->AceType != ACCESS_ALLOWED_ACE_TYPE ||
            !trusted_sid(&((ACCESS_ALLOWED_ACE *)ace)->SidStart, user->User.Sid)) ok = FALSE;
    }
    free(user);
    LocalFree(descriptor);
    return ok;
}

static napi_value private_path(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
    if (argc != 1) { napi_throw_type_error(env, NULL, "Expected path or descriptor"); return NULL; }
    int fd;
    BOOL ok;
    if (napi_get_value_int32(env, arg, &fd) == napi_ok) {
        ok = private_handle(uv_get_osfhandle(fd));
    } else {
        wchar_t *path = path_arg(env, arg);
        if (!path) return NULL;
        HANDLE file = open_path(path, READ_CONTROL | FILE_READ_ATTRIBUTES);
        free(path);
        ok = file != INVALID_HANDLE_VALUE && private_handle(file);
        if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    }
    napi_get_boolean(env, ok, &result);
    return result;
}

static napi_value private_root(napi_env env, napi_callback_info info) {
    napi_value arg;
    size_t argc = 1;
    napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
    wchar_t *path = argc == 1 ? path_arg(env, arg) : NULL;
    if (!path) return NULL;
    TOKEN_USER *user = process_user();
    LPWSTR sid = NULL;
    PSECURITY_DESCRIPTOR security = NULL;
    DWORD error = ERROR_SUCCESS;
    if (!user || !ConvertSidToStringSidW(user->User.Sid, &sid)) error = ERROR_INVALID_SID;
    if (!error) {
        wchar_t sddl[512];
        swprintf_s(sddl, 512, L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;%ls)", sid);
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &security, NULL))
            error = GetLastError();
    }
    if (!error) {
        SECURITY_ATTRIBUTES sa = { sizeof(sa), security, FALSE };
        if (!CreateDirectoryW(path, &sa)) {
            error = GetLastError();
            if (error == ERROR_ALREADY_EXISTS) error = ERROR_SUCCESS;
        }
    }
    if (!error) {
        HANDLE file = open_path(path, READ_CONTROL | FILE_READ_ATTRIBUTES);
        BY_HANDLE_FILE_INFORMATION attrs;
        if (file == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file, &attrs) ||
            !(attrs.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || !private_handle(file)) error = ERROR_ACCESS_DENIED;
        if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    }
    if (security) LocalFree(security);
    if (sid) LocalFree(sid);
    free(user);
    free(path);
    return error ? failure(env, "Create or verify private library directory", error) : undefined_value(env);
}

NAPI_MODULE_INIT() {
    napi_property_descriptor methods[] = {
        {"flock", NULL, flock_file, NULL, NULL, NULL, napi_default, NULL},
        {"syncDirectory", NULL, sync_directory, NULL, NULL, NULL, napi_default, NULL},
        {"isPrivate", NULL, private_path, NULL, NULL, NULL, napi_default, NULL},
        {"ensurePrivateRoot", NULL, private_root, NULL, NULL, NULL, napi_default, NULL}
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    napi_value constants;
    napi_create_object(env, &constants);
    const char *names[] = {"LOCK_SH", "LOCK_EX", "LOCK_NB"};
    for (int i = 0; i < 3; ++i) {
        napi_value number;
        napi_create_int32(env, 1 << i, &number);
        napi_set_named_property(env, constants, names[i], number);
    }
    napi_set_named_property(env, exports, "constants", constants);
    return exports;
}
