import CoreGraphics
import Foundation
import ImageIO
import QuickLookThumbnailing
import UniformTypeIdentifiers

let arguments = CommandLine.arguments
guard arguments.count == 4, let side = Double(arguments[1]) else {
  FileHandle.standardError.write(Data("usage: quicklook-thumbnail <size> <input> <output.png>\n".utf8))
  exit(2)
}

let request = QLThumbnailGenerator.Request(
  fileAt: URL(fileURLWithPath: arguments[2]),
  size: CGSize(width: side, height: side),
  scale: 1,
  representationTypes: .thumbnail
)

do {
  let thumbnail = try await QLThumbnailGenerator.shared.generateBestRepresentation(for: request)
  let output = URL(fileURLWithPath: arguments[3]) as CFURL
  guard
    let file = CGImageDestinationCreateWithURL(output, UTType.png.identifier as CFString, 1, nil)
  else { exit(1) }
  CGImageDestinationAddImage(file, thumbnail.cgImage, nil)
  exit(CGImageDestinationFinalize(file) ? 0 : 1)
} catch {
  FileHandle.standardError.write(Data("\(error)\n".utf8))
  exit(1)
}
