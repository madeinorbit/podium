Pod::Spec.new do |s|
  s.name = 'PodiumStartup'
  s.version = '1.0.0'
  s.summary = 'Bounded native launch diagnostics'
  s.description = 'Monotonic lifecycle timings and a public unified-log sink for startup phases.'
  s.author = 'Podium'
  s.homepage = 'https://github.com/madeinorbit/podium'
  s.platforms = { :ios => '16.4' }
  s.source = { git: '' }
  s.static_framework = true
  s.swift_version = '5.9'
  s.dependency 'ExpoModulesCore'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
