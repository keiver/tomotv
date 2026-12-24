#include <metal_stdlib>
using namespace metal;

// Experimental luminance compression. One thread owns one 4:2:0 block.
kernel void pq709(texture2d<float, access::read> yIn [[texture(0)]],
                  texture2d<float, access::read> uvIn [[texture(1)]],
                  texture2d<float, access::write> yOut [[texture(2)]],
                  texture2d<float, access::write> uvOut [[texture(3)]],
                  constant float &scale [[buffer(0)]], uint2 block [[thread_position_in_grid]]) {
    if (block.x >= uvOut.get_width() || block.y >= uvOut.get_height()) return;
    float2 uv = (uvIn.read(block).rg * (65535.f / 256.f) - 128.f) / 224.f;
    float3 offset = float3(1.4746f * uv.y, -0.164553f * uv.x - 0.571353f * uv.y, 1.8814f * uv.x);
    float steps = scale < 1.f / 255.f ? 4.f : 1.f;
    float2 chroma = 0;
    for (uint i = 0; i < 4; ++i) {
        uint2 pos = 2 * block + uint2(i & 1, i >> 1);
        float y = (yIn.read(pos).r * (65535.f / 256.f) - 16.f) / 219.f;
        float3 p = pow(saturate(y + offset), float3(32.f / 2523.f));
        float3 rgb = 100.f * pow(max(p - 3424.f/4096.f, 0.f) / (2413.f/128.f - 2392.f/128.f * p),
                                float3(16384.f / 2610.f));
        float3 linear = float3(dot(rgb, float3(1.6605, -0.5876, -0.0729)),
                               dot(rgb, float3(-0.1246, 1.1329, -0.0083)),
                               dot(rgb, float3(-0.0182, -0.1006, 1.1188)));
        const float3 weights = float3(0.2126, 0.7152, 0.0722);
        linear = saturate(linear / (1.f + max(0.f, dot(linear, weights))));
        float3 gamma = select(4.5f * linear, 1.099f * pow(linear, float3(0.45f)) - 0.099f, linear >= 0.018f);
        float luma = dot(gamma, weights);
        chroma += (gamma.br - luma) / float2(1.8556, 1.5748);
        yOut.write(float4(round((16.f + 219.f * luma) * steps) * (scale / steps)), pos);
    }
    uvOut.write(float4(round((128.f + 56.f * chroma) * steps) * (scale / steps), 0, 1), block);
}
