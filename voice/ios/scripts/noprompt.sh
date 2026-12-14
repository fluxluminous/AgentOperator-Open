# Sourced by build.sh and publish-ota.sh: nothing in a phone build may raise a dialog on the owner's
# screen (no Keychain, no password, no askpass). See LESSONS 2026-11-30 prompt-free pods.
#   - git never asks: no terminal prompt, no askpass, no credential helper (the empty value
#     clears Xcode's system osxkeychain helper), ssh in BatchMode (fails instead of prompting).
#   - Every `:git =>` pod in the Podfile is fetched by us over SSH (the existing key; without one,
#     anonymously over https, which a public repo never answers with a sign-in) into a bare
#     mirror under ios/build/pod-mirrors, and git rewrites that pod's https URL to the mirror,
#     so CocoaPods clones from disk. Any other https git URL is rewritten to a path that does not
#     exist, so git can never reach a server over https (where a credential lookup could happen).
#   - xcodebuild: no Swift packages may be referenced (checked by ao_no_swiftpm before building),
#     and NOPROMPT_XCODE carries -packageAuthorizationProvider netrc (no ~/.netrc: no Keychain)
#     plus -disableAutomaticPackageResolution, so even a stray package could not be fetched.
#   - Never run `swift build` / `swift package` for this app (SwiftPM reads the Keychain).
export GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/usr/bin/false SSH_ASKPASS=/usr/bin/false SSH_ASKPASS_REQUIRE=never
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=15"
NOPROMPT_XCODE=(-packageAuthorizationProvider netrc -disableAutomaticPackageResolution)

ao_pod_mirrors() {   # $1 = ios dir
    local ios="$1" mirrors="$1/build/pod-mirrors" n=0 name url tag repo dir
    mkdir -p "$mirrors"
    export GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=
    n=1
    while IFS='|' read -r name url tag; do
        [ -n "$url" ] || continue
        repo="${url#https://github.com/}"; repo="${repo%.git}"
        [ "$repo" != "$url" ] || { echo "noprompt: $name is not on github.com ($url)" >&2; return 1; }
        dir="$mirrors/${repo//\//_}.git"
        if ! git --git-dir="$dir" rev-parse -q --verify "refs/tags/$tag" >/dev/null 2>&1; then
            echo "noprompt: fetching $name $tag over SSH"
            rm -rf "$dir"
            if ! GIT_CONFIG_COUNT=1 git clone -q --bare --depth 1 --branch "$tag" "git@github.com:$repo.git" "$dir"; then
                # No GitHub SSH key (a newcomer's Mac): the pod is public, so fetch it over https
                # anonymously. Still no dialog: the credential helper is cleared (GIT_CONFIG_KEY_0),
                # terminal prompts and askpass are off, and a public clone never asks for one.
                echo "noprompt: SSH failed, fetching $name $tag over https (public, no sign-in)"
                rm -rf "$dir"
                GIT_CONFIG_COUNT=1 git clone -q --bare --depth 1 --branch "$tag" "$url" "$dir"
            fi
        fi
        eval "export GIT_CONFIG_KEY_$n=url.file://$dir.insteadOf GIT_CONFIG_VALUE_$n=$url"
        n=$((n + 1))
    done < <(sed -n "s/^ *pod '\([^']*\)', *:git *=> *'\([^']*\)', *:tag *=> *'\([^']*\)'.*/\1|\2|\3/p" "$ios/native/App/Podfile")
    eval "export GIT_CONFIG_KEY_$n=url.file:///nonexistent/https-git-is-off/.insteadOf GIT_CONFIG_VALUE_$n=https://"
    export GIT_CONFIG_COUNT=$((n + 1))
}

ao_no_swiftpm() {    # $1 = ios dir; fails if any project in the workspace references a Swift package
    local hits
    hits="$(grep -l 'SwiftPackageReference' "$1"/native/App/App.xcodeproj/project.pbxproj "$1"/native/App/Pods/Pods.xcodeproj/project.pbxproj 2>/dev/null || true)"
    [ -z "$hits" ] || { echo "noprompt: Swift package references found, refusing to build: $hits" >&2; return 1; }
}
