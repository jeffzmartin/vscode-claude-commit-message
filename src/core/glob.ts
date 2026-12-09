/**
 * Minimal glob matcher, enough for exclusion patterns:
 *   *    any run of characters except "/"
 *   **   any run of characters including "/"
 *   ?    one character except "/"
 *   {a,b} alternatives
 * A pattern without "/" matches the file name in any directory (like .gitignore).
 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let groupDepth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      groupDepth++;
      re += '(?:';
    } else if (c === '}' && groupDepth > 0) {
      groupDepth--;
      re += ')';
    } else if (c === ',' && groupDepth > 0) {
      re += '|';
    } else {
      re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

export class GlobSet {
  private readonly pathPatterns: RegExp[] = [];
  private readonly namePatterns: RegExp[] = [];

  constructor(patterns: string[]) {
    for (const raw of patterns) {
      let p = raw.trim().replace(/^\.\//, '');
      if (!p) {
        continue;
      }
      // A trailing "/" means everything below that directory: "build/" matches
      // any directory named build; "src/gen/" only the one at that path.
      if (p.endsWith('/')) {
        const anchored = p.slice(0, -1).includes('/');
        p = anchored ? `${p}**` : `**/${p}**`;
      }
      if (p.includes('/')) {
        this.pathPatterns.push(globToRegExp(p.replace(/^\//, '')));
      } else {
        this.namePatterns.push(globToRegExp(p));
      }
    }
  }

  matches(filePath: string): boolean {
    const name = filePath.slice(filePath.lastIndexOf('/') + 1);
    return (
      this.namePatterns.some((r) => r.test(name)) ||
      this.pathPatterns.some((r) => r.test(filePath))
    );
  }
}
