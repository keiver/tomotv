import CoreImage
import CoreVideo
import Metal
import Foundation

typealias RenderJob = () throws -> Double

final class Renderer {
    let context: CIContext
    let input: CGColorSpace
    let output: CGColorSpace
    let kernel: Kernel?

    init(shader: Bool) throws {
        guard let device = MTLCreateSystemDefaultDevice(),
              let pq = CGColorSpace(name: CGColorSpace.itur_2100_PQ),
              let bt709 = CGColorSpace(name: CGColorSpace.itur_709) else { throw BenchError("Missing GPU or color space") }
        context = CIContext(mtlDevice: device, options: [.cacheIntermediates: false])
        input = pq
        output = bt709
        kernel = shader ? try Kernel(device) : nil
    }

    func submit(_ source: CVPixelBuffer, _ dst: CVPixelBuffer) throws -> RenderJob {
        if let kernel { return try kernel.submit(source, dst) }
        let image = CIImage(cvPixelBuffer: source, options: [.colorSpace: input, .toneMapHDRtoSDR: true])
        let size = CGSize(width: CVPixelBufferGetWidth(dst), height: CVPixelBufferGetHeight(dst))
        let scaled = image.transformed(by: CGAffineTransform(scaleX: size.width / image.extent.width, y: size.height / image.extent.height))
        let target = CIRenderDestination(pixelBuffer: dst)
        target.colorSpace = output
        let task = try context.startTask(toRender: scaled, to: target)
        return {
            try withExtendedLifetime((source, dst, target)) {
                try task.waitUntilCompleted().kernelExecutionTime
            }
        }
    }
}

final class Kernel {
    let cache: CVMetalTextureCache
    let queue: MTLCommandQueue
    let pipeline: MTLComputePipelineState

    init(_ device: MTLDevice) throws {
        var textures: CVMetalTextureCache?
        guard CVMetalTextureCacheCreate(nil, nil, device, nil, &textures) == kCVReturnSuccess,
              let textures, let queue = device.makeCommandQueue(),
              let url = Bundle.main.url(forResource: "PQ", withExtension: "metal"),
              let function = try device.makeLibrary(source: String(contentsOf: url, encoding: .utf8), options: nil)
                .makeFunction(name: "pq709") else { throw BenchError("Metal setup failed") }
        self.queue = queue
        cache = textures
        pipeline = try device.makeComputePipelineState(function: function)
    }

    func submit(_ source: CVPixelBuffer, _ dst: CVPixelBuffer) throws -> RenderJob {
        func texture(_ buffer: CVPixelBuffer, _ plane: Int, _ format: MTLPixelFormat) throws -> CVMetalTexture {
            var ref: CVMetalTexture?
            guard CVMetalTextureCacheCreateTextureFromImage(nil, cache, buffer, nil, format,
                CVPixelBufferGetWidthOfPlane(buffer, plane), CVPixelBufferGetHeightOfPlane(buffer, plane),
                plane, &ref) == kCVReturnSuccess, let ref else { throw BenchError("Unsupported Metal plane") }
            return ref
        }
        let ten = CVPixelBufferGetPixelFormatType(dst) == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
        let refs = try [texture(source, 0, .r16Unorm), texture(source, 1, .rg16Unorm),
                        texture(dst, 0, ten ? .r16Unorm : .r8Unorm), texture(dst, 1, ten ? .rg16Unorm : .rg8Unorm)]
        guard let command = queue.makeCommandBuffer(), let compute = command.makeComputeCommandEncoder() else {
            throw BenchError("No command encoder")
        }
        compute.setComputePipelineState(pipeline)
        for (i, ref) in refs.enumerated() {
            guard let plane = CVMetalTextureGetTexture(ref) else { throw BenchError("Missing plane") }
            compute.setTexture(plane, index: i)
        }
        var scale: Float = ten ? 256.0 / 65535 : 1.0 / 255
        compute.setBytes(&scale, length: MemoryLayout<Float>.size, index: 0)
        let w = CVPixelBufferGetWidthOfPlane(dst, 1), h = CVPixelBufferGetHeightOfPlane(dst, 1)
        compute.dispatchThreadgroups(MTLSize(width: (w+7)/8, height: (h+7)/8, depth: 1),
                                     threadsPerThreadgroup: MTLSize(width: 8, height: 8, depth: 1))
        compute.endEncoding()
        command.commit()
        return {
            try withExtendedLifetime((source, dst, refs)) {
                command.waitUntilCompleted()
                guard command.status == .completed else { throw BenchError("GPU command failed") }
                return command.gpuEndTime - command.gpuStartTime
            }
        }
    }
}
