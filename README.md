# MJM Sintonia — músicas e podcasts em um só lugar

App web (PWA) feito só com HTML, CSS e JavaScript. Não precisa de servidor nem de chave de API.

## O que ele faz
- **Mais tocadas no Brasil** (Deezer), todos os gêneros e por gênero, com prévia de 30 s e botão para ouvir completa no Spotify.
- **Músicas completas** de artistas independentes do Audius: as que estão em alta, por gênero, e busca.
- **Podcasts** pelo diretório do Apple Podcasts: descobrir por tema, buscar, ver episódios e seguir programas.
- **Player** com fila, anterior/próxima, barra de tempo, −15 s/+30 s e velocidade (só em podcasts).
- Volta o episódio de onde você parou.
- Controles na tela de bloqueio do celular (Media Session).
- **Favoritos**, podcasts seguidos e fila ficam salvos no próprio aparelho.
- Botões para abrir a mesma busca no **Spotify, YouTube Music, Apple Music e Deezer**.
- Dá para instalar na tela inicial como app.

## Como rodar no computador
1. Descompacte a pasta.
2. No terminal, dentro dela, rode: `python3 -m http.server 8080`
3. Abra http://localhost:8080

## Como publicar de graça (e abrir no celular)
- **Netlify Drop:** abra https://app.netlify.com/drop e arraste a pasta. Você recebe um link na hora.
- **GitHub Pages:** suba os arquivos num repositório e ative o Pages.

No celular, abra o link e escolha "Adicionar à tela inicial".

## Arquivos
- `index.html`: estrutura da tela
- `style.css`: visual
- `app.js`: APIs, player, fila, favoritos
- `sw.js` e `manifest.json`: permitem instalar como app
- `icon.svg`, `icon-*.png`: ícones MJM Sintonia

## Próximos passos possíveis
- Login com Spotify (Web Playback SDK) para assinantes Premium. Exige aprovação do Spotify para uso público.
- Apple MusicKit para assinantes do Apple Music.
- Importar podcasts por link RSS. Exige um pequeno servidor (proxy), porque muitos feeds bloqueiam acesso direto pelo navegador.
- Versão nativa Android/iOS com Capacitor ou React Native.
