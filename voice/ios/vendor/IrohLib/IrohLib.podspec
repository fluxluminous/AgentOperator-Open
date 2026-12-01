# Local pod for iroh's Swift binding (the link, LinkCore.swift). The two files it wraps are
# fetched by ios/scripts/fetch-iroh.sh (pinned to iroh-ffi v1.2.0 = iroh 1.4.1, checksummed).
Pod::Spec.new do |s|
  s.name                = 'IrohLib'
  s.version             = '1.2.0'
  s.summary             = 'iroh Swift binding (n0-computer/iroh-ffi v1.2.0), vendored'
  s.homepage            = 'https://github.com/n0-computer/iroh-ffi'
  s.license             = { :type => 'MIT OR Apache-2.0' }
  s.author              = 'n0 team'
  s.source              = { :path => '.' }
  s.ios.deployment_target = '17.0'
  s.swift_version       = '5.9'
  s.static_framework    = true
  s.source_files        = 'IrohLib.swift'
  s.vendored_frameworks = 'Iroh.xcframework'
  s.frameworks          = 'SystemConfiguration', 'Network'
end
