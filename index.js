import dotenv from 'dotenv';
dotenv.config();
import axios from 'axios';
import { TwitterApi } from 'twitter-api-v2';
import { Octokit } from '@octokit/rest';
import http from 'http';
import { Resvg } from '@resvg/resvg-js';
import sharp from 'sharp';

// --- GITHUB CONFIG ---
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPO = process.env.GITHUB_REPO;
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || "main";

const octokit = new Octokit({ auth: GITHUB_TOKEN });

// Environment variables check
const requiredEnvVars = [
  'TWITTER_APP_KEY',
  'TWITTER_APP_SECRET',
  'TWITTER_ACCESS_TOKEN',
  'TWITTER_ACCESS_SECRET',
  'COLLECTION_SLUGS',
  'GITHUB_TOKEN',
  'GITHUB_REPO'
];

for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    console.error(`Missing environment variable: ${envVar}`);
    process.exit(1);
  }
}

const twitterClient = new TwitterApi({
  appKey: process.env.TWITTER_APP_KEY,
  appSecret: process.env.TWITTER_APP_SECRET,
  accessToken: process.env.TWITTER_ACCESS_TOKEN,
  accessSecret: process.env.TWITTER_ACCESS_SECRET,
});

const COLLECTION_SLUGS = process.env.COLLECTION_SLUGS.split(',').map(s => s.trim()).filter(Boolean);
const CHECK_INTERVAL = parseInt(process.env.CHECK_INTERVAL) || 600000; // 10 min default

function getPath(slug) {
  return `tweeted_sales_${slug}.json`;
}

async function loadTweetedSales(slug) {
  try {
    const { data } = await octokit.repos.getContent({
      owner: GITHUB_REPO.split('/')[0],
      repo: GITHUB_REPO.split('/')[1],
      path: getPath(slug),
      ref: GITHUB_BRANCH
    });
    const content = Buffer.from(data.content, 'base64').toString();
    return new Set(JSON.parse(content));
  } catch (e) {
    if (e.status === 404) {
      console.log(`Tracking file not found for ${slug}, creating new one`);
    } else {
      console.log(`Error loading tracking file (${e.status || e.message}), starting with empty set`);
    }
    return new Set();
  }
}

async function saveTweetedSales(slug, set) {
  const path = getPath(slug);
  let sha = undefined;
  try {
    const { data } = await octokit.repos.getContent({
      owner: GITHUB_REPO.split('/')[0],
      repo: GITHUB_REPO.split('/')[1],
      path,
      ref: GITHUB_BRANCH
    });
    sha = data.sha;
  } catch (e) {
    if (e.status !== 404) {
      console.log(`Error checking file (${e.status || e.message})`);
    }
  }
  try {
    await octokit.repos.createOrUpdateFileContents({
      owner: GITHUB_REPO.split('/')[0],
      repo: GITHUB_REPO.split('/')[1],
      path,
      message: `update tweeted sales for ${slug}`,
      content: Buffer.from(JSON.stringify(Array.from(set))).toString('base64'),
      branch: GITHUB_BRANCH,
      sha
    });
  } catch (e) {
    console.error(`Error saving to GitHub (${e.status || e.message}):`, e.message);
  }
}

// Format ETH price with correct decimals (max 4)
const formatEthPrice = (ethValue) => {
  if (ethValue === 0) return '0.00';
  if (ethValue >= 1) return ethValue.toFixed(2);
  if (ethValue >= 0.1) return ethValue.toFixed(3);
  return ethValue.toFixed(4);
};

// Get ETH price in USD
const getEthPrice = async () => {
  try {
    const response = await axios.get('https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT', {
      timeout: 10000
    });
    const price = parseFloat(response.data.price);
    console.log('ETH price (Binance):', price);
    return price;
  } catch (error) {
    console.log('Could not fetch ETH price, using 3000 USD');
    if (error.code === 'ETIMEDOUT' || error.code === 'ECONNRESET') {
      console.error('Network error with Binance');
    } else {
      console.error('Binance error:', error?.response?.status, error?.response?.data, error?.message);
    }
    return 3000;
  }
};

// Detect native size of an SVG (viewBox or width/height)
const getSVGNativeSize = (svgString) => {
  // viewBox format: viewBox="0 0 32 32" -> native size 32x32
  const viewBoxMatch = svgString.match(/viewBox\s*=\s*["']?\s*[\d\.\-\s]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)/i);
  
  if (viewBoxMatch) {
    const width = parseFloat(viewBoxMatch[1]);
    const height = parseFloat(viewBoxMatch[2]);
    if (width <= 64 && height <= 64) {
      return {
        width: width,
        height: height
      };
    }
  }

  const widthMatch = svgString.match(/width\s*=\s*["']?(\d+(?:\.\d+)?)/i);
  const heightMatch = svgString.match(/height\s*=\s*["']?(\d+(?:\.\d+)?)/i);

  if (widthMatch && heightMatch) {
    const width = parseFloat(widthMatch[1]);
    const height = parseFloat(heightMatch[1]);
    if (width <= 64 && height <= 64) {
      return {
        width: width,
        height: height
      };
    }
  }
  
  return null;
};

// Detect if SVG is pixel art (treat all small SVGs as pixel art for sharp upscale)
const isPixelArtSVG = (svgString) => {
  const nativeSize = getSVGNativeSize(svgString);
  if (nativeSize && nativeSize.width <= 64 && nativeSize.height <= 64) return true;
  return true;
};

// Upscale pixel art to Twitter-friendly size using nearest-neighbor (no blur)
const upscalePixelArtToTwitterSize = async (imageBuffer, width, height) => {
  const baseSize = Math.max(width, height);
  let scale = Math.ceil(1200 / baseSize);
  if (scale % 10 !== 0) scale = Math.ceil(scale / 10) * 10;
  if (scale * baseSize > 1920) scale = Math.floor(1920 / baseSize);
  const newWidth = width * scale;
  const newHeight = height * scale;
  const buffer = await sharp(imageBuffer)
    .resize(newWidth, newHeight, { kernel: 'nearest', withoutEnlargement: false })
    .png({ compressionLevel: 9, quality: 100 })
    .toBuffer();
  console.log(`Pixel art upscaled to ${newWidth}x${newHeight} (x${scale})`);
  return buffer;
};

// Download and convert image (PNG/SVG to Twitter-ready PNG)
const downloadAndConvertImage = async (imageUrl) => {
  try {
    console.log(`Downloading image: ${imageUrl}`);
    const response = await axios.get(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 10000
    });

    const imageBuffer = Buffer.from(response.data);
    const contentType = response.headers['content-type'] || '';

    if (contentType.includes('image/png') || contentType.includes('image/jpeg') || contentType.includes('image/jpg')) {
      try {
        const metadata = await sharp(imageBuffer).metadata();
        const isSmall = metadata.width <= 64 && metadata.height <= 64;

        if (isSmall) {
          console.log(`Pixel art PNG detected (${metadata.width}x${metadata.height})`);
          return await upscalePixelArtToTwitterSize(imageBuffer, metadata.width, metadata.height);
        }
        console.log(`PNG detected (${metadata.width}x${metadata.height})`);
        if (metadata.width > 1200) {
          const resizedBuffer = await sharp(imageBuffer)
            .resize(1200, null, { withoutEnlargement: true })
            .png({ compressionLevel: 9 })
            .toBuffer();
          console.log('PNG resized for Twitter');
          return resizedBuffer;
        }
        return imageBuffer;
      } catch (err) {
        console.log('Could not analyze PNG, using as-is');
        return imageBuffer;
      }
    }

    if (contentType.includes('image/svg+xml') || imageUrl.endsWith('.svg') || imageBuffer.toString('utf8').trim().startsWith('<svg')) {
      console.log('Converting SVG to PNG...');
      const svgString = imageBuffer.toString('utf8');
      const isPixelArt = isPixelArtSVG(svgString);

      if (isPixelArt) {
        console.log('Pixel art SVG detected');
        const nativeSize = getSVGNativeSize(svgString);
        let targetNativeWidth = 32;
        let targetNativeHeight = 32;
        if (nativeSize) {
          targetNativeWidth = Math.round(nativeSize.width);
          targetNativeHeight = Math.round(nativeSize.height);
          console.log(`Native size from viewBox: ${targetNativeWidth}x${targetNativeHeight}`);
        }
        const resvgNative = new Resvg(svgString, {
          fitTo: { mode: 'width', value: targetNativeWidth },
        });
        const pngDataNative = resvgNative.render();
        const nativeBuffer = pngDataNative.asPng();
        const metadata = await sharp(nativeBuffer).metadata();
        return await upscalePixelArtToTwitterSize(nativeBuffer, metadata.width, metadata.height);
      }
      const resvg = new Resvg(svgString, {
        fitTo: { mode: 'width', value: 1200 },
      });
      const pngData = resvg.render();
      const pngBuffer = pngData.asPng();
      console.log('SVG converted to PNG');
      return pngBuffer;
    }

    console.log('Converting image with sharp...');
    try {
      const metadata = await sharp(imageBuffer).metadata();
      const isSmall = metadata.width <= 64 && metadata.height <= 64;
      if (isSmall) {
        return await upscalePixelArtToTwitterSize(imageBuffer, metadata.width, metadata.height);
      }
      const convertedBuffer = await sharp(imageBuffer)
        .resize(1200, null, { withoutEnlargement: true })
        .png()
        .toBuffer();
      console.log('Image converted to PNG');
      return convertedBuffer;
    } catch (err) {
      const convertedBuffer = await sharp(imageBuffer)
        .resize(1200, null, { withoutEnlargement: true })
        .png()
        .toBuffer();
      console.log('Image converted to PNG');
      return convertedBuffer;
    }
  } catch (error) {
    console.error('Error downloading/converting image:', error.message);
    return null;
  }
};

const uploadMediaToTwitter = async (imageBuffer) => {
  try {
    const mediaId = await twitterClient.v1.uploadMedia(imageBuffer, {
      mimeType: 'image/png'
    });
    console.log('Image uploaded to Twitter (mediaId:', mediaId, ')');
    return mediaId;
  } catch (error) {
    console.error('Error uploading to Twitter:', error.message);
    return null;
  }
};

// Group sales into sweeps (same transaction or very close timestamps)
const groupSalesIntoSweeps = (sales) => {
  const sweeps = [];
  const processed = new Set();
  
  for (let i = 0; i < sales.length; i++) {
    if (processed.has(i)) continue;
    
    const currentSale = sales[i];
    const sweep = [currentSale];
    processed.add(i);
    
    const transactionHash = currentSale.transaction;
    const timestamp = new Date(currentSale.event_timestamp || currentSale.created_date || Date.now()).getTime();
    
    for (let j = i + 1; j < sales.length; j++) {
      if (processed.has(j)) continue;
      
      const otherSale = sales[j];
      const otherTimestamp = new Date(otherSale.event_timestamp || otherSale.created_date || Date.now()).getTime();
      const timeDiff = Math.abs(timestamp - otherTimestamp);
      
      if (otherSale.transaction === transactionHash || timeDiff < 5000) {
        sweep.push(otherSale);
        processed.add(j);
      }
    }
    
    sweeps.push(sweep);
  }
  
  return sweeps;
};

const fetchSalesForCollection = async (slug) => {
  let tweetedSales = await loadTweetedSales(slug);
  try {
    console.log(`Checking sales for ${slug}...`);
    const url = `https://api.opensea.io/api/v2/events/collection/${slug}`;
    const res = await axios.get(url, {
      headers: {
        'accept': 'application/json',
        'x-api-key': process.env.OPENSEA_API_KEY || ''
      },
      timeout: 30000,
      validateStatus: function (status) {
        return status < 500;
      }
    });

    const events = res.data.asset_events || [];
    const ethPrice = await getEthPrice();

    const newSales = events.filter(e => e.event_type === 'sale' && !tweetedSales.has(e.transaction)).reverse();

    if (newSales.length === 0) {
      console.log(`No new sales to tweet for ${slug}`);
      return;
    }

    const sweeps = groupSalesIntoSweeps(newSales);
    for (const sweep of sweeps) {
      if (sweep.length === 0) continue;
      
      const untweetedSweep = sweep.filter(s => !tweetedSales.has(s.transaction));
      if (untweetedSweep.length === 0) continue;
      
      const isSweep = untweetedSweep.length > 1;
      
      try {
        if (isSweep) {
          console.log(`Sweep detected: ${untweetedSweep.length} NFT(s)`);
          
          let totalEth = 0;
          let totalUsd = 0;
          const tokenIds = [];
          const imageUrls = [];
          
          for (const event of untweetedSweep) {
            const token = event.nft;
            const payment = event.payment;
            if (!payment || !token) continue;
            
            const priceEth = parseFloat(payment.quantity) / Math.pow(10, payment.decimals || 18);
            totalEth += priceEth;
            totalUsd += priceEth * ethPrice;
            
            tokenIds.push(token.identifier);
            
            const imageUrl = token.image_url || token.image || token.image_original_url || token.image_preview_url;
            if (imageUrl) imageUrls.push(imageUrl);
          }
          
          if (totalEth === 0) {
            console.log('Sweep skipped (missing price)');
            continue;
          }

          const countText = untweetedSweep.length === 1 ? 'NoPunks' : `${untweetedSweep.length} NoPunks`;
          const tokenIdsText = tokenIds.map(id => `#${id}`).join(', ');
          const openseaUrl = untweetedSweep[0].nft?.opensea_url || `https://opensea.io/collection/${slug}`;
          
          const tweet = `🚨 Sweep Alert 🚨\n\n${countText} have been purchased for ${formatEthPrice(totalEth)} ETH\n\nToken IDs: ${tokenIdsText}\n Lights out traits stay.\n\nOpensea link 🔗 ${openseaUrl}\n\n#NFTs #Opensea #Base`;

          let mediaId = null;
          if (imageUrls.length > 0) {
            const imageBuffer = await downloadAndConvertImage(imageUrls[0]);
            if (imageBuffer) {
              mediaId = await uploadMediaToTwitter(imageBuffer);
            }
          }
          
          const tweetData = mediaId 
            ? { text: tweet, media: { media_ids: [mediaId] } }
            : { text: tweet };
          await twitterClient.v2.tweet(tweetData);
          console.log('Tweeted Sweep Alert', mediaId ? '(with image)' : '(no image)');

          for (const event of untweetedSweep) {
            tweetedSales.add(event.transaction);
          }
          await saveTweetedSales(slug, tweetedSales);
          
        } else {
          const event = untweetedSweep[0];
          const token = event.nft;
          const payment = event.payment;
          if (!payment || !token) {
            console.log('Sale skipped (missing price or asset)');
            continue;
          }
          const priceEth = parseFloat(payment.quantity) / Math.pow(10, payment.decimals || 18);
          const usdPrice = priceEth * ethPrice;
          const tweet = `🔥 New sale for NoPunks \n\n${token.name || `NoPunks #${token.identifier}`} sold for ${formatEthPrice(priceEth)} ETH ($${usdPrice.toFixed(0)})\n Lights out traits stay.\n\n🔗 ${token.opensea_url}`;

          let mediaId = null;
          const imageUrl = token.image_url || token.image || token.image_original_url || token.image_preview_url;
          if (imageUrl) {
            const imageBuffer = await downloadAndConvertImage(imageUrl);
            if (imageBuffer) {
              mediaId = await uploadMediaToTwitter(imageBuffer);
            }
          } else {
            console.log('No image URL found for this NFT');
          }

          const tweetData = mediaId 
            ? { text: tweet, media: { media_ids: [mediaId] } }
            : { text: tweet };
          await twitterClient.v2.tweet(tweetData);
          console.log('Tweeted', mediaId ? '(with image)' : '(no image)');
          tweetedSales.add(event.transaction);
          await saveTweetedSales(slug, tweetedSales);
        }

        await new Promise(resolve => setTimeout(resolve, 2000));
      } catch (twitterError) {
        console.error('Twitter error:', twitterError.message);
        if (twitterError.code === 88 || twitterError.code === 429) {
          console.log('Tweet rate limit reached, pausing 15 minutes...');
          await new Promise(resolve => setTimeout(resolve, 15 * 60 * 1000));
          break;
        }
      }
    }
  } catch (err) {
    console.error(`Error for collection ${slug}:`, err.message);
    if (err.code === 'ETIMEDOUT' || err.code === 'ECONNRESET' || err.code === 'ENOTFOUND') {
      console.error(`Network error (${err.code}). Will retry next cycle.`);
    } else if (err.response?.status === 404) {
      console.error(`Collection not found (${slug}). Check the slug in your .env`);
    } else if (err.response?.status === 429) {
      console.log('OpenSea rate limit, pausing 2 minutes...');
      await new Promise(resolve => setTimeout(resolve, 2 * 60 * 1000));
    } else if (err.response?.status) {
      console.error(`HTTP error ${err.response.status}: ${err.response.statusText}`);
    } else {
      console.error('Unknown error:', err);
    }
  }
};

const fetchAllSales = async () => {
  for (const slug of COLLECTION_SLUGS) {
    await fetchSalesForCollection(slug);
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
};

console.log('Config: Twitter', process.env.TWITTER_APP_KEY ? 'yes' : 'no', '| GitHub', process.env.GITHUB_TOKEN ? 'yes' : 'no', '| OpenSea', process.env.OPENSEA_API_KEY ? 'yes' : 'no');
console.log('NFT Sales Bot started (Base)');
console.log(`Collections: ${COLLECTION_SLUGS.join(', ')}`);
console.log(`Check interval: ${CHECK_INTERVAL / 1000}s`);

fetchAllSales();
setInterval(fetchAllSales, CHECK_INTERVAL);

const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('NFT Sales Bot is running.\n');
}).listen(PORT, () => {
  console.log(`HTTP server listening on port ${PORT}`);
});