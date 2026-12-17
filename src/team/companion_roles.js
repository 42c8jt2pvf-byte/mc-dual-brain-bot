import path from 'node:path';

/** Validate the declarative role contract; this does not launch agents. */
export function validateCompanionRoles(doc) {
  if (!Array.isArray(doc?.roles) || doc.roles.length < 2) throw new Error('At least two roles are required');
  const names = new Set(), ports = new Set(), dirs = [], areas = new Set();
  const handoff = new Map();
  for (const role of doc.roles) {
    if (typeof role?.name !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(role.name)) throw new Error('Invalid Minecraft name');
    const name = role.name.toLowerCase();
    if (names.has(name)) throw new Error('Duplicate Minecraft name');
    names.add(name);
    for (const p of [role.bodyPort, role.brainPort]) {
      if (!Number.isInteger(p) || p < 1024 || p > 65535 || ports.has(p)) throw new Error('Invalid or duplicate service port');
      ports.add(p);
    }
    if (typeof role.stateDir !== 'string' || !/^state\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/.test(role.stateDir)) throw new Error('Use a role-specific relative state directory');
    const dir = path.posix.normalize(role.stateDir);
    if (dirs.some(d => d === dir || d.startsWith(dir + '/') || dir.startsWith(d + '/'))) throw new Error('State directories overlap');
    dirs.push(dir);
    if (!Array.isArray(role.workAreas) || role.workAreas.length === 0 || !Array.isArray(role.responsibilities) || role.responsibilities.length === 0 || role.responsibilities.some(s => typeof s !== 'string' || !s.trim())) throw new Error('Each role needs areas and responsibilities');
    for (const area of role.workAreas) {
      if (typeof area !== 'string' || !/^[a-z][a-z0-9-]*$/.test(area) || areas.has(area)) throw new Error('Invalid or shared exclusive work area');
      areas.add(area);
    }
    if (typeof role.handoff?.area !== 'string' || !/^[a-z][a-z0-9-]*$/.test(role.handoff.area) || !['deliver','receive'].includes(role.handoff.mode)) throw new Error('Invalid handoff declaration');
    const modes = handoff.get(role.handoff.area) ?? [];
    modes.push(role.handoff.mode);
    handoff.set(role.handoff.area, modes);
  }
  for (const [area, modes] of handoff) {
    if (areas.has(area) || modes.length !== 2 || !modes.includes('deliver') || !modes.includes('receive')) throw new Error('Each shared handoff needs one deliverer and one receiver outside exclusive areas');
  }
  return true;
}
