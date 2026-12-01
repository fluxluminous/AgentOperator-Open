#!/usr/bin/env ruby
# add-watch-target.rb: add the Apple Watch app (target AgentOperatorWatch, sources in
# voice/ios/watch/) to ios/native/App/App.xcodeproj. Idempotent; build.sh runs it after
# patch-native.py and `cap sync`, so the target survives a fresh `npx cap add ios`.
#   ruby add-watch-target.rb            target only; the iPhone app does not embed it
#   ruby add-watch-target.rb --embed    also: App depends on it and embeds it (Embed Watch Content)
# Embedding is opt-in because Xcode can only sign a watch app for devices once an Apple Watch
# is registered on the team: until then an embedded watch app would break the iPhone device
# build. build.sh embeds when AO_WATCH=1 or site.json has "ios": {"watch": true}.
# Needs the xcodeproj gem; build.sh runs this with CocoaPods' own Ruby gems (GEM_HOME).
require 'xcodeproj'

NAME = 'AgentOperatorWatch'
IOS = File.expand_path('..', __dir__)
PROJ = File.join(IOS, 'native', 'App', 'App.xcodeproj')
WATCH_REL = '../../watch' # from native/App (SRCROOT) to voice/ios/watch
SOURCES = %w[AgentOperatorWatchApp.swift WatchLink.swift].freeze
EMBED_PHASE = 'Embed Watch Content'

embed = ARGV.include?('--embed')
project = Xcodeproj::Project.open(PROJ)
app = project.targets.find { |t| t.name == 'App' } or abort('add-watch-target: no App target')
app_settings = app.build_configurations.first.build_settings
app_bundle = app_settings['PRODUCT_BUNDLE_IDENTIFIER'] or abort('add-watch-target: App has no bundle id')
team = app_settings['DEVELOPMENT_TEAM']

watch = project.targets.find { |t| t.name == NAME }
watch ||= project.new_target(:application, NAME, :watchos, '10.0', nil, :swift)

# Files: one group pointing at voice/ios/watch.
group = project.main_group.children.find { |g| g.display_name == NAME } || project.main_group.new_group(NAME, WATCH_REL, :group)
group.path = WATCH_REL
group.source_tree = '<group>'
ref = lambda do |file|
  group.files.find { |f| f.path == file } || group.new_reference(file)
end
SOURCES.each do |f|
  r = ref.call(f)
  watch.source_build_phase.add_file_reference(r, true)
end
watch.resources_build_phase.add_file_reference(ref.call('Assets.xcassets'), true)
# new_target links Foundation from a fixed SDK path (WatchOS26.0.sdk): Swift links it anyway,
# and a pinned SDK path breaks on the next Xcode.
watch.frameworks_build_phase.files.dup.each do |bf|
  bf.remove_from_project if bf.file_ref&.path.to_s.include?('WatchOS')
end
fw = project.frameworks_group.children.find { |g| g.display_name == 'watchOS' }
if fw
  fw.children.dup.each { |f| f.remove_from_project if f.path.to_s.include?('WatchOS') }
  fw.remove_from_project if fw.children.empty?
end
ref.call('Info.plist') # listed, not copied (INFOPLIST_FILE)

watch.build_configurations.each do |c|
  s = c.build_settings
  app_cfg = app.build_configurations.find { |x| x.name == c.name } || app.build_configurations.first
  s['PRODUCT_NAME'] = '$(TARGET_NAME)'
  s['PRODUCT_BUNDLE_IDENTIFIER'] = "#{app_bundle}.watchkitapp"
  s['COMPANION_BUNDLE_ID'] = app_bundle # Info.plist WKCompanionAppBundleIdentifier
  s['INFOPLIST_FILE'] = "#{WATCH_REL}/Info.plist"
  s['GENERATE_INFOPLIST_FILE'] = 'NO'
  s['SDKROOT'] = 'watchos'
  s['SUPPORTED_PLATFORMS'] = 'watchos watchsimulator'
  s['WATCHOS_DEPLOYMENT_TARGET'] = '10.0'
  s['TARGETED_DEVICE_FAMILY'] = '4'
  s['SWIFT_VERSION'] = '5.0'
  s['CODE_SIGN_STYLE'] = 'Automatic'
  s['CODE_SIGN_IDENTITY'] = 'Apple Development'
  s['DEVELOPMENT_TEAM'] = team if team
  s['ASSETCATALOG_COMPILER_APPICON_NAME'] = 'AppIcon'
  s.delete('ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME') # no AccentColor asset
  s['SKIP_INSTALL'] = 'YES' # archived inside App.app, never on its own
  s['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks']
  # The embedded app's versions must match the iPhone app's (publish-ota.sh overrides
  # CURRENT_PROJECT_VERSION for the whole build, so both get the same build number).
  s['MARKETING_VERSION'] = app_cfg.build_settings['MARKETING_VERSION'] || '1.0'
  s['CURRENT_PROJECT_VERSION'] = app_cfg.build_settings['CURRENT_PROJECT_VERSION'] || '1'
end

phase = app.copy_files_build_phases.find { |p| p.name == EMBED_PHASE }
dep = app.dependencies.find { |d| d.target == watch }
if embed
  app.add_dependency(watch) unless dep
  phase ||= app.new_copy_files_build_phase(EMBED_PHASE)
  phase.dst_subfolder_spec = '16' # products directory
  phase.dst_path = '$(CONTENTS_FOLDER_PATH)/Watch'
  unless phase.files_references.include?(watch.product_reference)
    bf = phase.add_file_reference(watch.product_reference, true)
    bf.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
  end
else
  if dep
    app.dependencies.delete(dep)
    dep.remove_from_project
  end
  phase&.remove_from_project
end

project.save
puts "add-watch-target: #{NAME} (#{app_bundle}.watchkitapp)#{embed ? ', embedded in App' : ', not embedded'}"
