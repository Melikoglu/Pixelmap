# Pixelmap — Cloudflare başlangıç projesi

Bu paket, mevcut `pixtr` HTML haritasını koruyarak Cloudflare Workers + Durable Objects üzerinde ortak gerçek zamanlı dünya ve sohbet için ilk çalışan altyapıyı hazırlar.

## İçerik
- `public/index.html`: Mevcut oyun dosyanız; gerçek zamanlı WebSocket piksel senkronizasyonu ve sohbet olayları bağlandı.
- `src/worker.js`: Tek ortak dünya Durable Object'i; piksel durumunu SQLite'ta saklar, WebSocket ile tüm bağlı oyunculara yayınlar, Public ve DM mesajlarını saklar/iletir.
- `wrangler.jsonc`: Worker, statik dosyalar ve Durable Object yapılandırması.
- `package.json`: Wrangler komutları.

## GitHub'a yükleme
Depoda README.md haricindeki dosyalar yoksa bu ZIP'i açın ve içindeki dosyaları depo köküne yükleyin. `public/index.html` yolu korunmalı.

## Cloudflare ayarı
Cloudflare Workers projesinin Build command alanını boş bırakın. Deploy command `npx wrangler deploy` olabilir. Bu yapılandırma `wrangler.jsonc` içinden okunur. İlk dağıtım Durable Object için `v1` SQLite migration'ını da uygular.

Cloudflare projesinde GitHub deposunun kök dizini kullanılmalı. Build komutu gerekmez; Deploy komutu `npx wrangler deploy`.

## Önemli sınırlar — bu ilk çevrimiçi prototip
- Gerçek zamanlı piksel güncellemeleri ve Public/DM sohbet sunucu üzerinden senkronize edilir.
- Haritanın başlangıç çizimi mevcut HTML içindeki sabit temel haritadan gelir; oyuncuların sonradan değiştirdiği pikseller Durable Object SQLite'ta saklanır ve yeni bağlananlara aktarılır.
- Mevcut kayıt/giriş sistemi hâlâ tarayıcı `localStorage`'ında. Bu nedenle hesaplar cihazlar arasında taşınmaz ve sunucu tarafında doğrulanmış kimlik değildir. Kullanıcı adı taklit edilebilir. Arkadaşlara açık üretim yayını yapmadan önce sunucu tarafı kayıt/giriş, oturum doğrulama, yetki kontrolü, kötüye kullanım koruması ve hesap bazlı istatistik eklenmelidir.
- Sohbet resimleri ilk prototipte sınırlı boyutta mesaj içeriği olarak saklanır. Kalıcı ve ölçeklenebilir medya için sonraki aşamada R2 bucket bağlanmalıdır.
- “Kasmayı sıfıra indirme” garantisi verilemez. Bu ilk sürüm tüm güncel piksel değişikliklerini tüm bağlı istemcilere yayınlar; çok büyük ölçek için bölgesel/versiyonlu snapshot, rate limit, yük testleri ve R2/Cache optimizasyonları gerekir. Dünya yine her oyuncuda tam görünür.

## Yerel test (bilgisayar)
Node.js kurulu bir bilgisayarda proje klasöründe:

```bash
npm install
npx wrangler dev
```

Tarayıcıda Wrangler'ın verdiği localhost adresini açın. İki ayrı tarayıcı/cihaz oturumunda bir piksel atıp diğerinde güncellendiğini kontrol edin.

## Sağlık kontrolü
Dağıtım sonrası `https://SENIN-ADRESIN/api/health` adresi `{"ok":true,"service":"pixelmap-world"}` döndürmelidir.

## Çevrimiçi sayısı ve gerçek zamanlı piksel senkronu
- Çevrimiçi sayısı sunucudan gelir: açık WebSocket bağlantıları sayılır, istemci 25 sn'de bir ping atar, 90 sn sessiz kalan bağlantı sayılmaz. Sayıyı `/api/online` adresinden de görebilirsiniz.
- Sunucu piksel hakkını oyunla aynı mantıkla uygular: en çok 60 sn birikir, saniyede 1 dolar; sunucu piksel başına 3 sn ister (oyun 4 sn harcar), böylece hızlı çizilen pikseller düşmez.
- İstemci, sunucudan onay (ack) gelmemiş piksellerini hatırlar; bağlantı kopup gelince yeniden gönderir. Koptuğunu fark etmediği bağlantıyı 70 sn sessizlikten sonra yeniler.
