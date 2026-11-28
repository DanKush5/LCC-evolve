// Per-install TLS identities. Git for Windows ships OpenSSL even without a system OpenSSL installation.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// Windows PowerShell and .NET can issue the same pinned certificate on a portable install.
function windowsIdentity(tmp) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {modulusLength:3072});
  const jwk = privateKey.export({format:'jwk'});
  const fields = {Modulus:'n',Exponent:'e',P:'p',Q:'q',DP:'dp',DQ:'dq',InverseQ:'qi',D:'d'};
  const parts = Object.entries(fields).map(([tag,k]) =>
    '<'+tag+'>'+Buffer.from(jwk[k],'base64url').toString('base64')+'</'+tag+'>');
  const script = `
    $ErrorActionPreference = 'Stop'
    $params = New-Object System.Security.Cryptography.CspParameters
    $params.Flags = [System.Security.Cryptography.CspProviderFlags]::CreateEphemeralKey
    $rsa = [System.Security.Cryptography.RSACryptoServiceProvider]::new($params)
    try {
      $rsa.FromXmlString([Console]::In.ReadToEnd())
      $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=lc-fleet', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
        [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
      $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
      $san.AddDnsName('lc-fleet')
      $request.CertificateExtensions.Add($san.Build())
      $now = [DateTimeOffset]::UtcNow
      $cert = $request.CreateSelfSigned($now.AddMinutes(-5),$now.AddYears(10))
      [Console]::Write([Convert]::ToBase64String($cert.RawData))
    } finally { $rsa.Dispose() }
  `;
  const der = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{
    input:'<RSAKeyValue>'+parts.join('')+'</RSAKeyValue>', encoding:'utf8', windowsHide:true, timeout:30000
  });
  const cert = new crypto.X509Certificate(Buffer.from(der.trim(),'base64'));
  fs.writeFileSync(path.join(tmp,'cert.pem'),cert.toString());
  fs.writeFileSync(path.join(tmp,'key.pem'),privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600});
}

export function identity(home, role) {
  const dir = path.join(home, 'secrets', role);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'identity.json');
  if (!fs.existsSync(file)) {
    const tmp = fs.mkdtempSync(path.join(dir, 'generate-'));
    try {
      const args = ['req','-x509','-newkey','rsa:3072','-nodes','-days','3650','-subj','/CN=lc-fleet',
        '-addext','subjectAltName=DNS:lc-fleet','-keyout','key.pem','-out','cert.pem'];
      const candidates = ['openssl'];
      if (process.platform === 'win32') candidates.push(path.join(process.env.ProgramFiles || 'C:/Program Files','Git','usr','bin','openssl.exe'));
      for (const exe of candidates) {
        try { execFileSync(exe, args, { cwd:tmp, windowsHide:true, stdio:'ignore', timeout:30000 }); break; }
        catch (err) {
          if (exe !== candidates.at(-1)) continue;
          if (process.platform === 'win32') windowsIdentity(tmp);
          else throw new Error('OpenSSL is required to create the fleet identity');
        }
      }
      const pem = n => fs.readFileSync(path.join(tmp,n),'utf8');
      const output = path.join(tmp,'identity.json');
      fs.writeFileSync(output, JSON.stringify({key:pem('key.pem'), cert:pem('cert.pem')}), {mode:0o600});
      try { fs.linkSync(output,file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
  }
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
export const fingerprint = cert => new crypto.X509Certificate(cert).fingerprint256;
export const digest = value => crypto.createHash('sha256').update(value).digest('hex');
export function addresses() {
  return Object.values(os.networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal);
}
export function verifyInvite(invite, now = Date.now()) {
  const { package: pkg, cert, signature } = invite || {};
  if (pkg?.version !== 1 || pkg.profile !== 'worker' || pkg.fleetId !== fingerprint(cert) ||
      !crypto.verify('sha256', Buffer.from(JSON.stringify(pkg)), new crypto.X509Certificate(cert).publicKey, Buffer.from(signature || '', 'base64')))
    throw new Error('Invalid invitation signature');
  if (!Number.isFinite(pkg.expires) || pkg.expires <= now) throw new Error('Invitation expired');
  return pkg;
}

export const machineKeyPath = (home,id) => {
  if (!/^[a-f\d]{32}$/.test(id)) throw new Error('Invalid enrollment id');
  return path.join(home,'secrets','enrollments',id + '.key');
};
