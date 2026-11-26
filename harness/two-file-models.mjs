// A launcher-verified file digest selects the display and inference identity.
export const primaryTwoFileModel = Object.freeze({
  id:'qwen3-4b-local', label:'Qwen3-4B Q4_K_M', quantization:'Q4_K_M',
  sha256:'7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5',
});

const secondTwoFileModel = Object.freeze({
  id:'qwen25-coder-1.5b', label:'Qwen2.5-Coder 1.5B Q4_K_M', quantization:'Q4_K_M',
  sha256:'cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046',
});

const profiles = new Map(
  [primaryTwoFileModel,secondTwoFileModel].map(model=>[model.sha256,model]),
);

export function requireTwoFileModel(sha256) {
  const profile=profiles.get(sha256);
  if(!profile)throw Error('Unrecognized two-file model digest.');
  return profile;
}
