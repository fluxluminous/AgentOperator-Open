#!/usr/bin/env ruby
# add-live-target.rb: add the widget extension AgentOperatorLive (sources in voice/ios/live/ plus
# App/ActionTalkActivity.swift) to ios/native/App/App.xcodeproj, and embed it in the iPhone app.
# It draws the Live Activity the Action button shows while it records (ActionTalk.swift): Apple
# requires one while an AudioRecordingIntent records. It also offers the iOS 18 controls (Lock
# Screen, Control Center: ActionTalkControl.swift). Bundle id <app>.live; signing automatic
# (publish-ota.sh's -allowProvisioningUpdates creates its App ID and ad hoc profile). No
# entitlements. Idempotent; build.sh runs it after patch-native.py and `cap sync`, and the
# result is committed, so publish-ota.sh needs nothing more.
# Needs the xcodeproj gem; build.sh runs this with CocoaPods' own Ruby gems (GEM_HOME).
require 'xcodeproj'

NAME = 'AgentOperatorLive'
IOS = File.expand_path('..', __dir__)
PROJ = File.join(IOS, 'native', 'App', 'App.xcodeproj')
LIVE_REL = '../../live' # from native/App (SRCROOT) to voice/ios/live
EMBED_PHASE = 'Embed Foundation Extensions'

project = Xcodeproj::Project.open(PROJ)
app = project.targets.find { |t| t.name == 'App' } or abort('add-live-target: no App target')
app_settings = app.build_configurations.first.build_settings
app_bundle = app_settings['PRODUCT_BUNDLE_IDENTIFIER'] or abort('add-live-target: App has no bundle id')
team = app_settings['DEVELOPMENT_TEAM']

live = project.targets.find { |t| t.name == NAME }
live ||= project.new_target(:app_extension, NAME, :ios, '17.0', nil, :swift)

group = project.main_group.children.find { |g| g.display_name == NAME } || project.main_group.new_group(NAME, LIVE_REL, :group)
group.path = LIVE_REL
group.source_tree = '<group>'
ref = lambda do |file|
  group.files.find { |f| f.path == file } || group.new_reference(file)
end
live.source_build_phase.add_file_reference(ref.call('AgentOperatorLive.swift'), true)
ref.call('Info.plist') # listed, not copied (INFOPLIST_FILE)

# Shared with the app's own group: the Live Activity type, and the controls with their intents
# (ActionTalkControl.swift; the intents run in the app, the controls are drawn here).
app_group = project.main_group.children.find { |g| g.display_name == 'App' } or abort('add-live-target: no App group')
%w[ActionTalkActivity.swift ActionTalkControl.swift].each do |name|
  shared = app_group.files.find { |f| f.path == name } or abort("add-live-target: run patch-native.py first (#{name})")
  live.source_build_phase.add_file_reference(shared, true)
end

# new_target links Foundation from a fixed SDK path: Swift links it anyway, and a pinned SDK path
# breaks on the next Xcode.
live.frameworks_build_phase.files.dup.each do |bf|
  bf.remove_from_project if bf.file_ref&.path.to_s.include?('iPhoneOS')
end
fw = project.frameworks_group.children.find { |g| g.display_name == 'iOS' }
if fw
  fw.children.dup.each { |f| f.remove_from_project if f.path.to_s.include?('iPhoneOS') }
  fw.remove_from_project if fw.children.empty?
end

live.build_configurations.each do |c|
  s = c.build_settings
  app_cfg = app.build_configurations.find { |x| x.name == c.name } || app.build_configurations.first
  s['PRODUCT_NAME'] = '$(TARGET_NAME)'
  s['PRODUCT_BUNDLE_IDENTIFIER'] = "#{app_bundle}.live"
  s['INFOPLIST_FILE'] = "#{LIVE_REL}/Info.plist"
  s['GENERATE_INFOPLIST_FILE'] = 'NO'
  s['IPHONEOS_DEPLOYMENT_TARGET'] = '17.0'
  # A store copy (AO_STORE_BUILD=1) is iPhone only, as the app (patch-native.py); his copy: iPhone and iPad.
  s['TARGETED_DEVICE_FAMILY'] = ENV['AO_STORE_BUILD'] == '1' ? '1' : '1,2'
  s['SWIFT_VERSION'] = '5.0'
  # ActionTalkControl.swift: the controls here, the intents' work in the app.
  s['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = c.name == 'Debug' ? 'DEBUG AO_LIVE_EXTENSION' : 'AO_LIVE_EXTENSION'
  s['CODE_SIGN_STYLE'] = 'Automatic'
  s['CODE_SIGN_IDENTITY'] = 'Apple Development'
  s['DEVELOPMENT_TEAM'] = team if team
  s['SKIP_INSTALL'] = 'YES' # archived inside App.app, never on its own
  s['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
  s['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
  s.delete('ASSETCATALOG_COMPILER_APPICON_NAME')
  s.delete('ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME')
  # An embedded extension's versions must match the app's (publish-ota.sh overrides
  # CURRENT_PROJECT_VERSION for the whole build, so both get the same build number).
  s['MARKETING_VERSION'] = app_cfg.build_settings['MARKETING_VERSION'] || '1.0'
  s['CURRENT_PROJECT_VERSION'] = app_cfg.build_settings['CURRENT_PROJECT_VERSION'] || '1'
end

app.add_dependency(live) unless app.dependencies.find { |d| d.target == live }
phase = app.copy_files_build_phases.find { |p| p.name == EMBED_PHASE } || app.new_copy_files_build_phase(EMBED_PHASE)
phase.dst_subfolder_spec = '13' # PlugIns
phase.dst_path = ''
unless phase.files_references.include?(live.product_reference)
  bf = phase.add_file_reference(live.product_reference, true)
  bf.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
end

project.save
puts "add-live-target: #{NAME} (#{app_bundle}.live), embedded in App"
